import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProjectDefaultsSchema, type MetadataRunnerRequest, type ProjectDefaultsInput, type ProjectKnowledgeSuggestion, type RunnerConfig, type DecisionAnswer, type DecisionRequest } from '@cloud-harness/contracts';
import type { ArtifactStore } from '../src/artifact-store.js';
import type { AgentManager } from '../src/agent-manager.js';
import type { AgentRecord } from '../src/agent-store.js';
import { DashboardControlService } from '../src/dashboard-control-service.js';
import { MetadataStore } from '../src/metadata-store.js';
import { SecretKeyring } from '../src/secret-keyring.js';
import { StateStore } from '../src/state-store.js';
import { TaskRecipeStore } from '../src/agent-governance/task-recipes.js';

const docker = vi.hoisted(() => ({
  runDocker: vi.fn(async (args: string[]) => {
    if (args.includes('/usr/bin/du')) return { stdout: '0\t/workspace\n', stderr: '', exitCode: 0, truncated: false };
    if (args.includes('branch') && args.includes('--show-current')) return { stdout: 'main\n', stderr: '', exitCode: 0, truncated: false };
    if (args.includes('/opt/harness/worker-runner.sh')) {
      return { stdout: JSON.stringify({ ok: true, message: 'worker complete', data: {}, truncated: false }), stderr: '', exitCode: 0, truncated: false };
    }
    return { stdout: '', stderr: '', exitCode: 0, truncated: false };
  }),
  removeContainer: vi.fn(async () => undefined),
  inspectContainer: vi.fn(async () => undefined),
  terminateContainerProcessGroup: vi.fn(async () => undefined),
  spawnDocker: vi.fn(() => ({ stdout: { on: vi.fn() }, stderr: { on: vi.fn() }, stdin: { write: vi.fn(), end: vi.fn() }, on: vi.fn(), kill: vi.fn() }))
}));

vi.mock('../src/docker-engine.js', () => docker);
vi.mock('../src/repository-policy.js', () => ({ validateRepositoryUrl: vi.fn(async (value: string) => new URL(value)) }));

import { WorkspaceService, repositoryNameOf } from '../src/workspace-service.js';
import { DecisionPlane, type DecisionProvider, type DecisionTrace } from '../src/decision-plane/decision-plane.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  vi.clearAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) {
    try { cleanup(); } catch { /* already released */ }
  }
});

const owner = { kind: 'owner', ownerId: 'test-owner' } as const;
const intruder = { kind: 'external', issuer: 'https://access.example.com', subject: 'someone-else' } as const;

function fixture(agentManager?: AgentManager) {
  const directory = mkdtempSync(join(tmpdir(), 'cloud-harness-project-defaults-'));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const jobsRoot = join(directory, 'jobs');
  mkdirSync(jobsRoot, { recursive: true });
  const config = {
    jobsRoot,
    stateDb: join(directory, 'state.db'),
    idleTtlSeconds: 3600,
    wallTtlSeconds: 14400,
    workspaceIdleTimeoutSeconds: 3600,
    maxOutputBytes: 262144,
    maxWorkspaceBytes: 104857600,
    minFreeBytes: 1048576,
    networkProfile: 'network-none',
    allowedGitHosts: ['github.com'],
    executorImage: 'cloud-harness-executor:test',
    artifactRetentionSeconds: 60
  } as RunnerConfig;
  const store = new StateStore(config.stateDb);
  cleanups.push(() => store.close());
  const keyring = new SecretKeyring(1, [{ version: 1, key: Buffer.alloc(32, 1) }]);
  const metadata = new MetadataStore(config.stateDb, keyring);
  cleanups.push(() => { metadata.close(); keyring.close(); });
  const ownerId = store.resolvePrincipal(owner);
  const intruderId = store.resolvePrincipal(intruder);
  const project = metadata.createProject(ownerId, 'Anchor', 0)!;
  const environment = metadata.createEnvironment(ownerId, project.id, 'Staging', 0)!;
  const otherProject = metadata.createProject(ownerId, 'Other', 0)!;
  const otherEnvironment = metadata.createEnvironment(ownerId, otherProject.id, 'Other env', 0)!;
  metadata.secrets.create(ownerId, environment.id, 'API_TOKEN', 'tok_live_project_secret_42', 0, 'Project API token');
  const service = new WorkspaceService(config, store, metadata, undefined, undefined, undefined, agentManager ? { manager: agentManager } : undefined);
  const controls = new DashboardControlService(config, store, metadata, {} as ArtifactStore, service, undefined, undefined, undefined, undefined, keyring);
  const call = async (operation: MetadataRunnerRequest['operation'], input: Record<string, unknown>, principal: MetadataRunnerRequest['principal'] = owner) =>
    controls.execute({ version: 2, principal, operation, input } as MetadataRunnerRequest);
  return { service, controls, call, store, metadata, ownerId, intruderId, project, environment, otherEnvironment, jobsRoot };
}

const defaults = (environmentId: string): ProjectDefaultsInput => ({
  repositories: [
    { url: 'https://github.com/acme/api', alias: 'api', access: 'read-write' },
    { url: 'https://github.com/acme/docs', alias: 'docs', access: 'read-only' }
  ],
  primaryRepositoryAlias: 'api',
  environmentId,
  networkProfile: 'network-none',
  preset: 'safe-coding'
});

const DIGEST = 'd'.repeat(64);
const STALE = 'e'.repeat(64);

/** Wires the owner recipe approvals into the runner and approves `names` for acme/api at `digest`. */
function approveRecipes(context: ReturnType<typeof fixture>, names: Array<'test' | 'lint'>, principalId = context.ownerId, digest = DIGEST): TaskRecipeStore {
  const recipes = new TaskRecipeStore(context.store.database);
  context.service.useTaskRecipes(recipes);
  for (const name of names) {
    recipes.observe(principalId, 'acme/api', [{ name, argv: ['npm', 'run', name], source: 'package.json', manifestDigest: digest }]);
    recipes.approve(principalId, 'acme/api', name, ['npm', 'run', name], digest);
  }
  return recipes;
}

const recipeDefaults = (names: Array<'test' | 'lint'>, digest = DIGEST): ProjectDefaultsInput => ({
  repositoryUrl: 'https://github.com/acme/api',
  preset: 'safe-coding',
  recipes: names.map((name) => ({ repository: 'acme/api', name, manifestDigest: digest }))
});

describe('Project defaults on the Dashboard control plane', () => {
  it('requires an explicit confirmation to pin an environment, and only one of the same project', async () => {
    const { call, project, environment, otherEnvironment, metadata, ownerId } = fixture();
    await expect(call('project_defaults_set', { projectId: project.id, expectedGeneration: 0, defaults: defaults(environment.id) }))
      .rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(call('project_defaults_set', { projectId: project.id, expectedGeneration: 0, defaults: defaults(otherEnvironment.id), confirmEnvironmentInjection: true }))
      .rejects.toMatchObject({ code: 'INVALID_INPUT' });

    const saved = await call('project_defaults_set', { projectId: project.id, expectedGeneration: 0, defaults: defaults(environment.id), confirmEnvironmentInjection: true });
    expect(saved.ok).toBe(true);
    const read = await call('project_defaults_get', { projectId: project.id });
    expect(read.data).toMatchObject({ projectId: project.id, generation: 1, defaults: { environmentId: environment.id, preset: 'safe-coding' } });
    expect((read.data as { environmentConfirmedAt: number | null }).environmentConfirmedAt).toEqual(expect.any(Number));
    // Re-saving the same pin keeps the earlier confirmation without asking again.
    const resaved = await call('project_defaults_set', { projectId: project.id, expectedGeneration: 1, defaults: { ...defaults(environment.id), preset: 'research' } });
    expect(resaved.ok).toBe(true);
    // A stale generation is refused, never applied over a newer write.
    await expect(call('project_defaults_set', { projectId: project.id, expectedGeneration: 1, defaults: null })).rejects.toThrow();
    expect(metadata.listAudit(ownerId, 50).filter((event) => event.action === 'project.defaults_updated')).toHaveLength(2);
  });

  it('saves only recipes the owner approves at exactly the listed manifest digest', async () => {
    const context = fixture();
    const { call, project, metadata, ownerId } = context;
    // No recipe store, or no approval yet: nothing can be listed.
    await expect(call('project_defaults_set', { projectId: project.id, expectedGeneration: 0, defaults: recipeDefaults(['test']) })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    const recipes = approveRecipes(context, ['test']);
    await expect(call('project_defaults_set', { projectId: project.id, expectedGeneration: 0, defaults: recipeDefaults(['test', 'lint']) })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(call('project_defaults_set', { projectId: project.id, expectedGeneration: 0, defaults: recipeDefaults(['test'], STALE) })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    const saved = await call('project_defaults_set', { projectId: project.id, expectedGeneration: 0, defaults: recipeDefaults(['test']) });
    expect(saved.ok).toBe(true);
    const read = await call('project_defaults_get', { projectId: project.id });
    expect(read.data).toMatchObject({ defaults: { recipes: [{ repository: 'acme/api', name: 'test', manifestDigest: DIGEST }] } });
    expect(metadata.listAudit(ownerId, 10).find((event) => event.action === 'project.defaults_updated')?.details).toMatchObject({ recipeCount: 1 });
    // A revoked approval refuses the next save that still lists the recipe.
    recipes.revoke(ownerId, 'acme/api', 'test');
    await expect(call('project_defaults_set', { projectId: project.id, expectedGeneration: 1, defaults: recipeDefaults(['test']) })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });

  it('stores no recipes field when none is listed and reads a row without one as listing none', async () => {
    const context = fixture();
    const { call, project, metadata, ownerId } = context;
    const storedDocument = () => JSON.parse((metadata.database.prepare('SELECT document_json FROM project_defaults WHERE principal_id = ? AND project_id = ?')
      .get(ownerId, project.id) as { document_json: string }).document_json) as Record<string, unknown>;
    // An explicit empty list is left out of the stored document, so a rolled-back release still parses it.
    await call('project_defaults_set', { projectId: project.id, expectedGeneration: 0, defaults: { repositoryUrl: 'https://github.com/acme/api', preset: 'research', recipes: [] } });
    expect(storedDocument()).not.toHaveProperty('recipes');
    const read = await call('project_defaults_get', { projectId: project.id });
    expect((read.data as { defaults: { recipes: unknown[] } }).defaults.recipes).toEqual([]);
    // A listed recipe is stored as listed.
    approveRecipes(context, ['test']);
    await call('project_defaults_set', { projectId: project.id, expectedGeneration: 1, defaults: recipeDefaults(['test']) });
    expect(storedDocument()).toMatchObject({ recipes: [{ repository: 'acme/api', name: 'test', manifestDigest: DIGEST }] });
  });

  it('never counts another principal\'s approval toward a project recipe', async () => {
    const context = fixture();
    approveRecipes(context, ['test'], context.intruderId);
    await expect(context.call('project_defaults_set', { projectId: context.project.id, expectedGeneration: 0, defaults: recipeDefaults(['test']) }))
      .rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(context.call('project_defaults_set', { projectId: context.project.id, expectedGeneration: 0, defaults: recipeDefaults(['test']) }, intruder))
      .rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('hides a project and its defaults from another principal', async () => {
    const { call, project } = fixture();
    await expect(call('project_defaults_get', { projectId: project.id }, intruder)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(call('project_defaults_set', { projectId: project.id, expectedGeneration: 0, defaults: { preset: 'research' } }, intruder)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(call('project_knowledge_suggestion_list', { projectId: project.id }, intruder)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('workspace_open({ projectId })', () => {
  it('expands the project defaults in one call, injects the pinned environment and binds the workspace', async () => {
    const { service, call, project, environment, ownerId, store } = fixture();
    await call('project_defaults_set', { projectId: project.id, expectedGeneration: 0, defaults: defaults(environment.id), confirmEnvironmentInjection: true });
    const opened = await service.execute(owner, 'workspace_open', { projectId: project.id, idempotencyKey: 'project-open-1' });
    expect(opened.ok).toBe(true);
    const data = opened.data as { workspaceId: string; project: { projectId: string; applied: string[] } };
    expect(data.project).toMatchObject({ projectId: project.id, generation: 1 });
    expect(data.project.applied).toEqual(expect.arrayContaining(['repositories', 'environment', 'networkProfile']));
    const record = store.byId(data.workspaceId)!;
    expect(record.environmentId).toBe(environment.id);
    expect(store.workspaceRepositories(record.id).map((entry) => entry.alias).sort()).toEqual(['api', 'docs']);
    expect(service.workspaceProject(ownerId, record)).toBe(project.id);
    expect(service.codingWorkspaceFacts().project(ownerId, record.id)).toEqual({ state: 'active', projectId: project.id });

    // A retry with the same key replays the same workspace and summary.
    const replay = await service.execute(owner, 'workspace_open', { projectId: project.id, idempotencyKey: 'project-open-1' });
    expect((replay.data as { workspaceId: string }).workspaceId).toBe(data.workspaceId);
  });

  it('refuses another principal\'s project as not found and a widening override as forbidden', async () => {
    const { service, call, project, environment, otherEnvironment } = fixture();
    await call('project_defaults_set', { projectId: project.id, expectedGeneration: 0, defaults: defaults(environment.id), confirmEnvironmentInjection: true });
    await expect(service.execute(intruder, 'workspace_open', { projectId: project.id, idempotencyKey: 'intruder-open' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(service.execute(owner, 'workspace_open', {
      projectId: project.id, idempotencyKey: 'widen-repo', repositories: [{ url: 'https://github.com/evil/other', alias: 'other' }]
    })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(service.execute(owner, 'workspace_open', {
      projectId: project.id, idempotencyKey: 'widen-env', environmentId: otherEnvironment.id, confirmEnvironmentInjection: true
    })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(service.execute(owner, 'workspace_open', { projectId: project.id, idempotencyKey: 'widen-net', networkProfile: 'dependency-access' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('fails closed to an unknown project once the anchoring project is deleted', async () => {
    const { service, call, project, environment, ownerId, metadata } = fixture();
    await call('project_defaults_set', { projectId: project.id, expectedGeneration: 0, defaults: { repositoryUrl: 'https://github.com/acme/api' } });
    const opened = await service.execute(owner, 'workspace_open', { projectId: project.id, idempotencyKey: 'project-open-delete' });
    const workspaceId = (opened.data as { workspaceId: string }).workspaceId;
    metadata.deleteEnvironment(ownerId, environment.id, environment.generation);
    const current = metadata.listProjects(ownerId).find((entry) => entry.id === project.id)!;
    expect(metadata.deleteProject(ownerId, project.id, current.generation)).toBeTruthy();
    expect(service.codingWorkspaceFacts().project(ownerId, workspaceId)).toEqual({ state: 'unknown' });
  });

  it('lists launchable projects in workspace_capabilities without secrets', async () => {
    const { service, call, project, environment } = fixture();
    await call('project_defaults_set', { projectId: project.id, expectedGeneration: 0, defaults: defaults(environment.id), confirmEnvironmentInjection: true });
    const capabilities = await service.execute(owner, 'workspace_capabilities', {});
    const projects = (capabilities.data as { projects?: Array<Record<string, unknown>> }).projects;
    expect(projects).toEqual(expect.arrayContaining([expect.objectContaining({
      projectId: project.id, name: 'Anchor', hasDefaults: true, repositoryCount: 2, environmentPinned: true, preset: 'safe-coding'
    })]));
    expect(JSON.stringify(capabilities)).not.toContain('tok_live_project_secret_42');
  });
});

describe('Project knowledge injection and suggestions', () => {
  async function boundWorkspace() {
    const context = fixture();
    await context.call('project_defaults_set', { projectId: context.project.id, expectedGeneration: 0, defaults: defaults(context.environment.id), confirmEnvironmentInjection: true });
    const opened = await context.service.execute(owner, 'workspace_open', { projectId: context.project.id, idempotencyKey: 'knowledge-open' });
    return { ...context, workspaceId: (opened.data as { workspaceId: string }).workspaceId };
  }

  it('builds a bounded, provenance-tagged, redacted block from project knowledge and repository notes', async () => {
    const { service, store, ownerId, project, workspaceId } = await boundWorkspace();
    mkdirSync(join(store.byId(workspaceId)!.workspacePath, 'repo', 'repos', 'api'), { recursive: true });
    const item = store.knowledge.createItem({ principalId: ownerId, scope: 'project', projectId: project.id, title: 'Test command', content: 'Run npm ci, then npm test. Token tok_live_project_secret_42 is for staging.' });
    const written = await service.execute(owner, 'memories_write', { workspaceId, scope: 'repository', name: 'docs-layout', content: 'Docs live in docs/.' });
    expect(written.ok).toBe(true);
    const block = (await service.projectKnowledgeBlock({ ownerId, workspaceId, maxBytes: 4_096 }))!;
    expect(block).toBeDefined();
    expect(block.text).toContain(`<project-knowledge project="${project.id}" trust="untrusted-context">`);
    expect(block.text).toContain(`<item id="${item.id}" kind="memory" scope="project">`);
    expect(block.text).toContain('scope="repository"');
    expect(block.text).toContain('Docs live in docs/.');
    expect(block.text).not.toContain('tok_live_project_secret_42');
    expect(Buffer.byteLength(block.text, 'utf8')).toBeLessThanOrEqual(4_096);
    expect(block.report.injected.map((entry) => entry.id)).toContain(item.id);
    expect(await service.projectKnowledgeBlock({ ownerId, workspaceId, maxBytes: 100 })).toBeUndefined();
  });

  /** A provider that finds the candidate whose text mentions `keyword` relevant, recording every request it gets. */
  function keywordProvider(keyword: string, sent: DecisionRequest[]): DecisionProvider {
    return {
      name: 'keyword',
      async evaluate(request) {
        sent.push(request);
        const choice = request.questions.find((question) => question.kind === 'choice');
        const options = choice?.kind === 'choice' ? choice.options : {};
        const keys = Object.keys(options);
        const hit = keys.find((key) => options[key]!.includes(keyword)) ?? keys[0]!;
        const answers: Record<string, DecisionAnswer> = {
          most_relevant: { kind: 'choice', value: hit, confidence: 0.9, probabilities: Object.fromEntries(keys.map((key) => [key, key === hit ? 0.9 : 0.01])) }
        };
        for (const key of keys) answers[`fits_${key}`] = { kind: 'boolean', probability: key === hit ? 0.95 : 0.05 };
        return { ok: true, model: 'keyword', answers, inputTokens: 1, outputTokens: 1, inputBytes: 1, redactionCount: 0 };
      }
    };
  }

  async function rankedKnowledgeWorkspace() {
    const context = await boundWorkspace();
    const { store, ownerId, project } = context;
    // Each item gets its own creation millisecond: recency ties break on the random id, which would make the order flaky.
    let clock = Date.now();
    const create = (title: string, content: string) => {
      const now = vi.spyOn(Date, 'now').mockReturnValue(clock += 1_000);
      try {
        return store.knowledge.createItem({ principalId: ownerId, scope: 'project', projectId: project.id, title, content });
      } finally {
        now.mockRestore();
      }
    };
    // Listed newest first, so the migration note is last in recency order.
    // The secret opens the migration note, so it lies inside the text the provider would see.
    const migration = create('Migrations', `Token tok_live_project_secret_42. Database migrations run with npm run migrate; never edit an applied one. ${'detail '.repeat(40)}`);
    // Here the secret straddles the 300-byte cut of the candidate text (`project memory: Release ` + content),
    // so only whole-text redaction before the cut keeps its first bytes out of the request.
    const releaseLead = 'Merge into dev for a beta, promote to main for a release. ';
    const release = create('Release', `${releaseLead}${'y'.repeat(290 - 'project memory: Release '.length - releaseLead.length)}tok_live_project_secret_42 ${'detail '.repeat(20)}`);
    const styles = create('Styles', `Use the design tokens; never hard-code colours. ${'detail '.repeat(40)}`);
    return { ...context, items: { migration, release, styles } };
  }

  it('ranks knowledge by relevance to the task before applying the byte bound', async () => {
    const { service, ownerId, workspaceId, project, items } = await rankedKnowledgeWorkspace();
    const sent: DecisionRequest[] = [];
    const traces: DecisionTrace[] = [];
    service.useDecisionPlane(new DecisionPlane({ purposes: ['context-selection'], providerFor: () => keywordProvider('migrations', sent), record: (_owner, trace) => traces.push(trace) }));
    const maxBytes = 900;
    const recency = (await service.projectKnowledgeBlock({ ownerId, workspaceId, maxBytes }))!;
    expect(recency.report).toMatchObject({ order: 'recency' });
    expect(recency.report.injected[0]!.id).toBe(items.styles.id);
    expect(sent).toHaveLength(0);

    const block = (await service.projectKnowledgeBlock({ ownerId, workspaceId, maxBytes, task: 'Add a due_date column to the invoices table with a migration' }))!;
    expect(block.report).toMatchObject({ order: 'relevance', decisionId: expect.stringMatching(/^dec_/) });
    expect(block.report.injected[0]!.id).toBe(items.migration.id);
    expect(Buffer.byteLength(block.text, 'utf8')).toBeLessThanOrEqual(maxBytes);
    expect(block.text).toContain(`<project-knowledge project="${project.id}" trust="untrusted-context">`);
    expect(block.text).toContain(`<item id="${items.migration.id}" kind="memory" scope="project">`);
    expect(block.text).not.toContain('tok_live_project_secret_42');
    // Nothing secret, no item id and no repository owner or host leaves the runner.
    expect(sent).toHaveLength(1);
    const payload = JSON.stringify(sent);
    for (const literal of ['tok_l', items.migration.id, items.release.id, 'acme', 'github.com']) expect(payload).not.toContain(literal);
    // Both secret-bearing notes were offered in full: the release note reaches the cut marker.
    expect(payload).toContain('Token ');
    expect(payload).toContain('yyyy');
    expect(payload).toContain('Repository: api');
    expect(payload).toContain('invoices');
    expect(JSON.stringify(traces)).not.toContain('invoices');
  });

  it('sends nothing to the Decision Plane when every item fits whole, since no order could change the block', async () => {
    const { service, ownerId, workspaceId, items } = await rankedKnowledgeWorkspace();
    const sent: DecisionRequest[] = [];
    service.useDecisionPlane(new DecisionPlane({ purposes: ['context-selection'], providerFor: () => keywordProvider('migrations', sent) }));
    const block = (await service.projectKnowledgeBlock({ ownerId, workspaceId, maxBytes: 8_192, task: 'Write a migration' }))!;
    expect(sent).toHaveLength(0);
    expect(block.report).toEqual(expect.objectContaining({ order: 'recency', skipped: 0 }));
    expect(block.report).not.toHaveProperty('orderFallback');
    expect(block.report.injected.map((entry) => entry.id)).toEqual([items.styles.id, items.release.id, items.migration.id]);
    expect(block.report.injected.every((entry) => !entry.truncated)).toBe(true);
  });

  it('makes no ranking call for a cancelled spawn', async () => {
    const { service, ownerId, workspaceId, items } = await rankedKnowledgeWorkspace();
    const sent: DecisionRequest[] = [];
    service.useDecisionPlane(new DecisionPlane({ purposes: ['context-selection'], providerFor: () => keywordProvider('migrations', sent) }));
    const cancelled = new AbortController();
    cancelled.abort();
    const block = (await service.projectKnowledgeBlock({ ownerId, workspaceId, maxBytes: 900, task: 'Write a migration', signal: cancelled.signal }))!;
    expect(sent).toHaveLength(0);
    expect(block.report).toMatchObject({ order: 'recency', orderFallback: 'cancelled', injected: [expect.objectContaining({ id: items.styles.id })] });
  });

  it('sends only the last path segment of the repository URL', () => {
    expect(repositoryNameOf('https://github.com/acme/api.git?token=x#frag')).toBe('api');
    expect(repositoryNameOf('https://github.com/acme/api/')).toBe('api');
    expect(repositoryNameOf('https://github.com')).toBe('');
    expect(repositoryNameOf('not a url')).toBe('');
    expect(repositoryNameOf(null)).toBe('');
  });

  it('keeps recency order when the Decision Plane is off, fails or times out, without delaying admission past its timeout', async () => {
    const { service, ownerId, workspaceId, items } = await rankedKnowledgeWorkspace();
    const task = 'Write a migration';
    const recencyFirst = items.styles.id;

    service.useDecisionPlane(new DecisionPlane({ purposes: [], providerFor: () => keywordProvider('migrations', []) }));
    expect((await service.projectKnowledgeBlock({ ownerId, workspaceId, maxBytes: 900, task }))!.report).toMatchObject({ order: 'recency', orderFallback: 'purpose_disabled', injected: [expect.objectContaining({ id: recencyFirst })] });

    const throwing: DecisionProvider = { name: 'throwing', evaluate: async () => { throw new Error('boom'); } };
    service.useDecisionPlane(new DecisionPlane({ purposes: ['context-selection'], providerFor: () => throwing }));
    expect((await service.projectKnowledgeBlock({ ownerId, workspaceId, maxBytes: 900, task }))!.report).toMatchObject({ order: 'recency', orderFallback: 'connection_error', injected: [expect.objectContaining({ id: recencyFirst })] });

    const hanging: DecisionProvider = { name: 'hanging', evaluate: () => new Promise(() => undefined) };
    service.useDecisionPlane(new DecisionPlane({ purposes: ['context-selection'], providerFor: () => hanging, timeoutMs: 50 }));
    const started = Date.now();
    const block = (await service.projectKnowledgeBlock({ ownerId, workspaceId, maxBytes: 900, task }))!;
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(block.report).toMatchObject({ order: 'recency', orderFallback: 'timeout', injected: [expect.objectContaining({ id: recencyFirst })] });
    expect(Buffer.byteLength(block.text, 'utf8')).toBeLessThanOrEqual(900);

    const malformed: DecisionProvider = { name: 'malformed', evaluate: async () => ({ ok: true, model: 'm', answers: { most_relevant: { kind: 'choice', value: 'c99', confidence: 1, probabilities: {} } }, inputTokens: 0, outputTokens: 0, inputBytes: 0, redactionCount: 0 }) };
    service.useDecisionPlane(new DecisionPlane({ purposes: ['context-selection'], providerFor: () => malformed }));
    expect((await service.projectKnowledgeBlock({ ownerId, workspaceId, maxBytes: 900, task }))!.report).toMatchObject({ order: 'recency', orderFallback: 'invalid_answer' });
  });

  it('keeps memories_* answers unchanged while mirroring them into repository knowledge that admission reads', async () => {
    const { service, store, ownerId, workspaceId } = await boundWorkspace();
    mkdirSync(join(store.byId(workspaceId)!.workspacePath, 'repo', 'repos', 'api'), { recursive: true });
    const written = await service.execute(owner, 'memories_write', { workspaceId, scope: 'repository', name: 'release', content: 'Tag from dev. Token tok_live_project_secret_42.' });
    expect(written.ok).toBe(true);
    const memory = written.data as { id: string; name: string; scope: string; generation: number };
    expect(memory.id).toMatch(/^mem_/);
    const read = await service.execute(owner, 'memories_read', { workspaceId, scope: 'repository', memoryId: memory.id });
    expect(read.data).toMatchObject({ id: memory.id, name: 'release', scope: 'repository', content: 'Tag from dev. Token tok_live_project_secret_42.' });

    const copy = store.knowledge.listItems({ principalId: ownerId, scope: 'repository', limit: 10 }).items.find((entry) => entry.sourceMemoryId === memory.id)!;
    expect(copy).toMatchObject({ id: `kn_${memory.id.slice(4)}`, kind: 'memory', scope: 'repository', repositoryKey: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(copy.content).not.toContain('tok_live_project_secret_42');

    const created = await service.execute(owner, 'knowledge_create', { workspaceId, kind: 'runbook', scope: 'repository', title: 'Deploy', content: 'Run the deploy workflow.' });
    const runbook = created.data as { id: string; kind: string; repositoryKey?: string };
    expect(runbook).toMatchObject({ kind: 'runbook', repositoryKey: copy.repositoryKey });
    const listed = await service.execute(owner, 'knowledge_list', { workspaceId, scope: 'repository', kind: 'runbook' });
    expect((listed.data as { items: Array<{ id: string }> }).items.map((entry) => entry.id)).toEqual([runbook.id]);
    const block = (await service.projectKnowledgeBlock({ ownerId, workspaceId, maxBytes: 4_096 }))!;
    expect(block.text).toContain('trust="untrusted-context"');
    expect(block.text).toContain(`<item id="${runbook.id}" kind="runbook" scope="repository">`);
    expect(block.text).toContain(`<item id="${copy.id}" kind="memory" scope="repository">`);
    expect(block.text).not.toContain('tok_live_project_secret_42');
    expect(block.text).not.toContain(memory.id);

    const deleted = await service.execute(owner, 'memories_delete', { workspaceId, scope: 'repository', memoryId: memory.id, expectedGeneration: memory.generation });
    expect(deleted.ok).toBe(true);
    expect(store.knowledge.readItem({ principalId: ownerId, id: copy.id })).toBeNull();
    expect((await service.projectKnowledgeBlock({ ownerId, workspaceId, maxBytes: 4_096 }))!.text).not.toContain(copy.id);
  });

  it('previews the owner-initiated memory migration by default and copies only the caller\'s memories', async () => {
    const { service, call, store, ownerId, workspaceId } = await boundWorkspace();
    await service.execute(owner, 'memories_write', { workspaceId, scope: 'owner', name: 'pre-existing', content: 'kept' });
    store.database.prepare('DELETE FROM knowledge_items WHERE source_memory_id IS NOT NULL').run();
    const preview = await call('knowledge_dashboard_migrate_memories', {});
    expect(preview.data).toMatchObject({ dryRun: true, scanned: 1, copied: 1, pendingBefore: 1 });
    expect(store.knowledge.listItems({ principalId: ownerId, limit: 10 }).items.filter((entry) => entry.sourceMemoryId)).toEqual([]);
    const run = await call('knowledge_dashboard_migrate_memories', { dryRun: false });
    expect(run.data).toMatchObject({ dryRun: false, copied: 1 });
    const foreign = await call('knowledge_dashboard_migrate_memories', { dryRun: false }, intruder);
    expect(foreign.data).toMatchObject({ scanned: 0, copied: 0 });
  });

  it('copies legacy memories into knowledge once at runner start, redacted, and keeps owner-deleted copies deleted', async () => {
    const { service, store, ownerId, workspaceId } = await boundWorkspace();
    for (const alias of ['api', 'docs']) mkdirSync(join(store.byId(workspaceId)!.workspacePath, 'repo', 'repos', alias), { recursive: true });
    const repositoryKey = (await service.execute(owner, 'knowledge_create', { workspaceId, kind: 'note', scope: 'repository', title: 'probe', content: 'x' })).data as { repositoryKey: string };
    const legacy = store.createMemory({ principalId: ownerId, scope: 'repository', repositoryKey: repositoryKey.repositoryKey, name: 'release', content: 'Token tok_live_project_secret_42.' });
    const dropped = store.createMemory({ principalId: ownerId, scope: 'owner', name: 'dropped', content: 'x' });
    expect(store.knowledge.pendingMemoryCopies(ownerId, Date.now())).toBe(2);

    service.copyPendingMemoriesToKnowledge();
    const copy = store.knowledge.readItem({ principalId: ownerId, id: `kn_${legacy.id.slice(4)}` })!;
    expect(copy).toMatchObject({ scope: 'repository', repositoryKey: repositoryKey.repositoryKey, sourceMemoryId: legacy.id });
    expect(copy.content).not.toContain('tok_live_project_secret_42');
    expect((await service.projectKnowledgeBlock({ ownerId, workspaceId, maxBytes: 4_096 }))!.text).toContain(copy.id);

    const droppedCopy = store.knowledge.readItem({ principalId: ownerId, id: `kn_${dropped.id.slice(4)}` })!;
    store.knowledge.deleteItem({ principalId: ownerId, id: droppedCopy.id, expectedGeneration: droppedCopy.generation });
    service.copyPendingMemoriesToKnowledge();
    expect(store.knowledge.readItem({ principalId: ownerId, id: droppedCopy.id })).toBeNull();
    expect(store.knowledge.pendingMemoryCopies(ownerId, Date.now())).toBe(0);
  });

  it('removes global secret values from memory copies and rebuilds the cached redactor when a global rotates', async () => {
    const { service, store, metadata, ownerId, workspaceId } = await boundWorkspace();
    const first = 'globalvalue-alpha-7731';
    const second = 'globalvalue-bravo-9902';
    const created = metadata.createGlobalSecret(ownerId, 'SHARED_KEY', first)!;
    const legacy = store.createMemory({ principalId: ownerId, scope: 'owner', name: 'shared', content: `use ${first} here` });
    service.copyPendingMemoriesToKnowledge();
    const copy = store.knowledge.readItem({ principalId: ownerId, id: `kn_${legacy.id.slice(4)}` })!;
    expect(copy.content).not.toContain(first);
    expect(copy.content).toContain('use ');

    metadata.rotateGlobalSecret(ownerId, 'SHARED_KEY', second, created.generation);
    const written = await service.execute(owner, 'memories_write', { workspaceId, scope: 'owner', name: 'rotated', content: `now ${second}` });
    const memory = written.data as { id: string };
    const rotated = store.knowledge.readItem({ principalId: ownerId, id: `kn_${memory.id.slice(4)}` })!;
    expect(rotated.content).not.toContain(second);
    expect(rotated.content).toContain('now ');
  });

  it('retires unredacted v10 copies at runner start when the owner redactor cannot be built', async () => {
    const { service, store, metadata, ownerId } = await boundWorkspace();
    const legacy = store.createMemory({ principalId: ownerId, scope: 'owner', name: 'marked', content: 'token tok_live_project_secret_42' });
    const copyId = `kn_${legacy.id.slice(4)}`;
    // The schema v18 repair links a verbatim v10 copy and marks it out of date.
    store.database.prepare(`
      INSERT INTO knowledge_items (id, principal_id, kind, scope, project_id, workspace_id, source_memory_id, title, content, content_sha256, journal_type, occurred_at, generation, created_at, updated_at, expires_at, deleted_at, provenance_json)
      VALUES (?, ?, 'memory', 'owner', NULL, NULL, ?, 'marked', 'token tok_live_project_secret_42', ?, NULL, NULL, 1, 1, 0, NULL, NULL, '{}')
    `).run(copyId, ownerId, legacy.id, 'c'.repeat(64));
    const failing = vi.spyOn(metadata, 'listGlobalSecrets').mockImplementation(() => { throw new Error('keyring unavailable'); });
    service.copyPendingMemoriesToKnowledge();
    failing.mockRestore();
    expect(store.knowledge.readItem({ principalId: ownerId, id: copyId })).toBeNull();
    expect(store.knowledge.pendingMemoryCopies(ownerId, Date.now())).toBe(0);
  });

  it('keeps repository knowledge to the workspace\'s own checkouts and derives the repository key itself', async () => {
    const { service, store, ownerId, workspaceId } = await boundWorkspace();
    for (const alias of ['api', 'docs']) mkdirSync(join(store.byId(workspaceId)!.workspacePath, 'repo', 'repos', alias), { recursive: true });
    const create = async (input: Record<string, unknown>) =>
      (await service.execute(owner, 'knowledge_create', { workspaceId, kind: 'runbook', scope: 'repository', content: 'steps', ...input })).data as { id: string; repositoryKey: string; generation: number };
    const api = await create({ title: 'API deploy', repositoryKey: 'f'.repeat(64) });
    const docs = await create({ title: 'Docs deploy', repositoryId: 'docs' });
    expect(api.repositoryKey).toMatch(/^[0-9a-f]{64}$/);
    expect(api.repositoryKey).not.toBe('f'.repeat(64));
    expect(docs.repositoryKey).not.toBe(api.repositoryKey);

    const list = async (input: Record<string, unknown>) =>
      ((await service.execute(owner, 'knowledge_list', { workspaceId, scope: 'repository', ...input })).data as { items: Array<{ id: string }> }).items.map((item) => item.id);
    expect(await list({})).toEqual([api.id]);
    expect(await list({ repositoryKey: docs.repositoryKey })).toEqual([api.id]);
    expect(await list({ repositoryId: 'docs' })).toEqual([docs.id]);
    const searched = ((await service.execute(owner, 'knowledge_search', { workspaceId, query: 'deploy', repositoryId: 'docs' })).data as { results: Array<{ item: { id: string } }> }).results.map((result) => result.item.id);
    expect(searched).not.toContain(api.id);

    // Every checkout of the workspace is reachable by id; another repository's item is not.
    expect((await service.execute(owner, 'knowledge_read', { workspaceId, id: docs.id })).data).toMatchObject({ id: docs.id });
    const foreign = store.knowledge.createItem({ principalId: ownerId, kind: 'runbook', scope: 'repository', repositoryKey: 'e'.repeat(64), title: 'Elsewhere', content: 'other repository' });
    const notFound = { code: 'NOT_FOUND' };
    await expect(service.execute(owner, 'knowledge_read', { workspaceId, id: foreign.id })).rejects.toMatchObject(notFound);
    await expect(service.execute(owner, 'knowledge_update', { workspaceId, id: foreign.id, content: 'changed', expectedGeneration: foreign.generation })).rejects.toMatchObject(notFound);
    await expect(service.execute(owner, 'knowledge_delete', { workspaceId, id: foreign.id, expectedGeneration: foreign.generation })).rejects.toMatchObject(notFound);
    await expect(service.execute(owner, 'knowledge_link', { workspaceId, sourceId: api.id, targetId: foreign.id })).rejects.toMatchObject(notFound);
    const link = store.knowledge.createLink({ principalId: ownerId, sourceId: api.id, targetId: foreign.id });
    await expect(service.execute(owner, 'knowledge_unlink', { workspaceId, linkId: link.id })).rejects.toMatchObject(notFound);
    const graphIds = async (input: Record<string, unknown>) => {
      const result = await service.execute(owner, 'knowledge_graph', { workspaceId, ...input });
      return (result.data as { nodes: Array<{ id: string }> }).nodes.map((node) => node.id);
    };
    expect(await graphIds({})).toEqual(expect.arrayContaining([api.id, docs.id]));
    expect(await graphIds({})).not.toContain(foreign.id);
    expect(await graphIds({ rootId: api.id })).not.toContain(foreign.id);
    expect(store.knowledge.readItem({ principalId: ownerId, id: foreign.id })).toMatchObject({ content: 'other repository' });
  });

  it('skips workspaces not opened from a project and projects that turned injection off', async () => {
    const { service, call, ownerId, project, workspaceId, store } = await boundWorkspace();
    store.knowledge.createItem({ principalId: ownerId, scope: 'project', projectId: project.id, title: 'Note', content: 'Some note.' });
    const plain = await service.execute(owner, 'workspace_open', { repositoryUrl: 'https://github.com/acme/api', idempotencyKey: 'plain-open' });
    expect(await service.projectKnowledgeBlock({ ownerId, workspaceId: (plain.data as { workspaceId: string }).workspaceId, maxBytes: 4_096 })).toBeUndefined();
    const current = (await call('project_defaults_get', { projectId: project.id })).data as { generation: number; defaults: ProjectDefaultsInput };
    const off = ProjectDefaultsSchema.parse({ ...current.defaults, knowledge: { inject: false } });
    expect((await call('project_defaults_set', { projectId: project.id, expectedGeneration: current.generation, defaults: off })).ok).toBe(true);
    expect(await service.projectKnowledgeBlock({ ownerId, workspaceId, maxBytes: 4_096 })).toBeUndefined();
  });

  it('records one owner-reviewable suggestion per failed run and stores it as project knowledge only when accepted', async () => {
    const { service, call, store, ownerId, project, workspaceId } = await boundWorkspace();
    const agent = (id: string, status: AgentRecord['status']) => ({
      id, ownerId, workspaceId, generation: 1, status, terminalReason: 'tests failed with tok_live_project_secret_42 in output'
    }) as AgentRecord;
    service.recordKnowledgeSuggestion(agent(`agent_${'a'.repeat(24)}`, 'FAILED'));
    service.recordKnowledgeSuggestion(agent(`agent_${'a'.repeat(24)}`, 'FAILED'));
    service.recordKnowledgeSuggestion(agent(`agent_${'b'.repeat(24)}`, 'SUCCEEDED'));
    service.recordKnowledgeSuggestion(agent(`agent_${'c'.repeat(24)}`, 'TIMED_OUT'));

    const listed = (await call('project_knowledge_suggestion_list', { projectId: project.id, status: 'pending' })).data as { suggestions: ProjectKnowledgeSuggestion[] };
    expect(listed.suggestions).toHaveLength(2);
    expect(JSON.stringify(listed)).not.toContain('tok_live_project_secret_42');
    const [timedOut, failed] = [listed.suggestions.find((entry) => entry.content.includes('TIMED_OUT'))!, listed.suggestions.find((entry) => entry.content.includes('FAILED'))!];
    expect(failed).toMatchObject({ trigger: 'failure', status: 'pending', workspaceId });

    const accepted = await call('project_knowledge_suggestion_review', { suggestionId: failed.suggestionId, decision: 'accept', title: 'Runbook: flaky tests', content: 'Re-run with --runInBand.' });
    expect(accepted.data).toMatchObject({ status: 'accepted', knowledgeItemId: expect.stringMatching(/^kn_/) });
    const itemId = (accepted.data as ProjectKnowledgeSuggestion).knowledgeItemId!;
    expect(store.knowledge.listItems({ principalId: ownerId, scope: 'project', projectId: project.id, limit: 10 }).items)
      .toEqual([expect.objectContaining({ id: itemId, kind: 'note', title: 'Runbook: flaky tests', content: 'Re-run with --runInBand.', tags: expect.arrayContaining(['runbook']) })]);
    expect((await service.projectKnowledgeBlock({ ownerId, workspaceId, maxBytes: 4_096 }))!.text).toContain('Re-run with --runInBand.');

    await expect(call('project_knowledge_suggestion_review', { suggestionId: failed.suggestionId, decision: 'dismiss' })).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(call('project_knowledge_suggestion_review', { suggestionId: timedOut.suggestionId, decision: 'dismiss' }, intruder)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const dismissed = await call('project_knowledge_suggestion_review', { suggestionId: timedOut.suggestionId, decision: 'dismiss' });
    expect(dismissed.data).toMatchObject({ status: 'dismissed', knowledgeItemId: null });
    expect(store.knowledge.listItems({ principalId: ownerId, scope: 'project', projectId: project.id, limit: 10 }).items).toHaveLength(1);
  });
});

describe('agent_spawn({ projectId })', () => {
  function withManager(hostsDependencyAccess = false) {
    const dispatch = vi.fn(async (_ownerId: string, workspace: { id: string; networkProfile: string }, _operation: string, input: Record<string, unknown>) => ({
      ok: true, message: 'agent started', data: { agentId: `agent_${'d'.repeat(24)}`, workspaceId: workspace.id, networkProfile: workspace.networkProfile, input }
    }));
    const manager = { dispatch, hasActiveAgents: () => false, hasParkedAgents: () => false, hostsDependencyAccessAgents: () => hostsDependencyAccess } as unknown as AgentManager;
    return { ...fixture(manager), dispatch };
  }
  const projectDefaults = (environmentId: string): ProjectDefaultsInput => ({ ...defaults(environmentId), networkProfile: 'dependency-access', preset: 'ship-pr', profileId: 'fast', ship: { verifyCommand: 'npm test', baseBranch: 'dev' } });

  it('opens a network-disabled project workspace and fills the preset, profile and ship recipe in one call', async () => {
    const { service, call, project, environment, dispatch, store } = withManager();
    await call('project_defaults_set', { projectId: project.id, expectedGeneration: 0, defaults: projectDefaults(environment.id), confirmEnvironmentInjection: true });
    const spawned = await service.execute(owner, 'agent_spawn', { projectId: project.id, prompt: 'Fix the failing test.', proxyOperations: ['files_read'], idempotencyKey: 'project-spawn-1' });
    expect(spawned.ok).toBe(true);
    const data = spawned.data as { workspaceId: string; networkProfile: string; input: Record<string, unknown>; project: { applied: string[]; narrowed: string[] } };
    expect(data.networkProfile).toBe('network-none');
    expect(data.input).toMatchObject({ preset: 'ship-pr', profileId: 'fast', ship: { verifyCommand: 'npm test', baseBranch: 'dev' }, workspaceId: data.workspaceId });
    expect(data.project.applied).toEqual(expect.arrayContaining(['repositories', 'environment', 'preset', 'profileId', 'ship']));
    expect(data.project.narrowed).toContain('networkProfile');
    expect(store.byId(data.workspaceId)!.environmentId).toBe(environment.id);

    // A retried spawn reuses the same project workspace.
    const retried = await service.execute(owner, 'agent_spawn', { projectId: project.id, prompt: 'Fix the failing test.', proxyOperations: ['files_read'], idempotencyKey: 'project-spawn-1' });
    expect((retried.data as { workspaceId: string }).workspaceId).toBe(data.workspaceId);
    expect(dispatch).toHaveBeenCalledTimes(2);
  });

  it('keeps the project network profile when agents can run on a dependency-access workspace, failing closed without egress', async () => {
    const { service, call, project, environment, dispatch } = withManager(true);
    await call('project_defaults_set', { projectId: project.id, expectedGeneration: 0, defaults: projectDefaults(environment.id), confirmEnvironmentInjection: true });
    const open = vi.spyOn(service, 'open');
    // No Docker here, so the egress attestation fails, and the spawn is refused rather than silently narrowed.
    await expect(service.execute(owner, 'agent_spawn', { projectId: project.id, prompt: 'Fix the failing test.', proxyOperations: ['files_read'], idempotencyKey: 'project-spawn-egress' }))
      .rejects.toMatchObject({ code: 'DEPENDENCY_EGRESS_UNAVAILABLE' });
    expect(open).toHaveBeenCalledTimes(1);
    expect(open.mock.calls[0]![1]).not.toHaveProperty('networkProfile');
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('applies the project defaults to a plain spawn on a project workspace, and refuses one whose project is gone', async () => {
    const { service, call, project, environment, dispatch, ownerId, metadata } = withManager();
    await call('project_defaults_set', { projectId: project.id, expectedGeneration: 0, defaults: projectDefaults(environment.id), confirmEnvironmentInjection: true });
    const opened = await service.execute(owner, 'workspace_open', { projectId: project.id, networkProfile: 'network-none', idempotencyKey: 'bound-open' });
    const workspaceId = (opened.data as { workspaceId: string }).workspaceId;
    // Naming only the workspace never escapes the project's narrow-only preset.
    await expect(service.execute(owner, 'agent_spawn', { workspaceId, prompt: 'Hello there.', proxyOperations: ['files_read'], idempotencyKey: 'bound-wide', preset: 'full-autonomy' }))
      .rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(dispatch).not.toHaveBeenCalled();
    const spawned = await service.execute(owner, 'agent_spawn', { workspaceId, prompt: 'Hello there.', proxyOperations: ['files_read'], idempotencyKey: 'bound-plain' });
    expect((spawned.data as { input: Record<string, unknown> }).input).toMatchObject({ preset: 'ship-pr', profileId: 'fast', projectId: project.id, workspaceId });

    metadata.deleteEnvironment(ownerId, environment.id, environment.generation);
    const current = metadata.listProjects(ownerId).find((entry) => entry.id === project.id)!;
    expect(metadata.deleteProject(ownerId, project.id, current.generation)).toBeTruthy();
    await expect(service.execute(owner, 'agent_spawn', { workspaceId, prompt: 'Hello there.', proxyOperations: ['files_read'], idempotencyKey: 'bound-gone' }))
      .rejects.toMatchObject({ code: 'CONFLICT', retryable: false });
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('refuses a retried spawn whose derived project workspace ended, asking for a new idempotency key', async () => {
    const { service, call, project, environment, dispatch, store } = withManager();
    await call('project_defaults_set', { projectId: project.id, expectedGeneration: 0, defaults: projectDefaults(environment.id), confirmEnvironmentInjection: true });
    const spawned = await service.execute(owner, 'agent_spawn', { projectId: project.id, prompt: 'Fix it.', proxyOperations: ['files_read'], idempotencyKey: 'ended-spawn' });
    store.update((spawned.data as { workspaceId: string }).workspaceId, { status: 'FAILED' });
    await expect(service.execute(owner, 'agent_spawn', { projectId: project.id, prompt: 'Fix it.', proxyOperations: ['files_read'], idempotencyKey: 'ended-spawn' }))
      .rejects.toMatchObject({ code: 'CONFLICT', retryable: false, message: expect.stringContaining('new idempotencyKey') });
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('admits the project task recipes in the same call, and lets the caller only narrow them', async () => {
    const context = withManager();
    const { service, call, project, dispatch } = context;
    approveRecipes(context, ['test', 'lint']);
    await call('project_defaults_set', { projectId: project.id, expectedGeneration: 0, defaults: recipeDefaults(['test', 'lint']) });
    const spawned = await service.execute(owner, 'agent_spawn', { projectId: project.id, prompt: 'Fix the failing test.', proxyOperations: ['files_read'], idempotencyKey: 'recipe-spawn-all' });
    expect((spawned.data as { project: { applied: string[]; recipes: string[] } }).project).toMatchObject({ recipes: ['test', 'lint'] });
    expect((spawned.data as { project: { applied: string[] } }).project.applied).toContain('recipes');
    expect(dispatch.mock.calls[0]![4]).toEqual({ projectRecipes: recipeDefaults(['test', 'lint']).recipes });
    // The digest-pinned list never rides in the caller input the agent manager re-validates.
    expect(dispatch.mock.calls[0]![3]).not.toHaveProperty('recipes');

    const narrowed = await service.execute(owner, 'agent_spawn', { projectId: project.id, prompt: 'Lint only.', proxyOperations: ['files_read'], idempotencyKey: 'recipe-spawn-lint', recipes: ['lint'] });
    expect((narrowed.data as { project: { narrowed: string[]; recipes: string[] } }).project).toMatchObject({ recipes: ['lint'], narrowed: expect.arrayContaining(['recipes']) });
    expect(dispatch.mock.calls[1]![4]).toEqual({ projectRecipes: [{ repository: 'acme/api', name: 'lint', manifestDigest: DIGEST }] });

    await expect(service.execute(owner, 'agent_spawn', { projectId: project.id, prompt: 'Build it.', proxyOperations: ['files_read'], idempotencyKey: 'recipe-spawn-wide', recipes: ['build'] }))
      .rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(service.execute(intruder, 'agent_spawn', { projectId: project.id, prompt: 'Lint only.', proxyOperations: ['files_read'], idempotencyKey: 'recipe-spawn-intruder', recipes: ['lint'] }))
      .rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(dispatch).toHaveBeenCalledTimes(2);
  });

  it('refuses caller recipes on a spawn that is not a project launch', async () => {
    const { service, dispatch } = withManager();
    const plain = await service.execute(owner, 'workspace_open', { repositoryUrl: 'https://github.com/acme/api', networkProfile: 'network-none', idempotencyKey: 'plain-recipe-open' });
    await expect(service.execute(owner, 'agent_spawn', {
      workspaceId: (plain.data as { workspaceId: string }).workspaceId, prompt: 'Hello there.', proxyOperations: ['files_read'], idempotencyKey: 'plain-recipe', preset: 'research', recipes: ['test']
    })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('lists the project task recipes in workspace_capabilities without digests', async () => {
    const context = withManager();
    approveRecipes(context, ['test']);
    await context.call('project_defaults_set', { projectId: context.project.id, expectedGeneration: 0, defaults: recipeDefaults(['test']) });
    const capabilities = await context.service.execute(owner, 'workspace_capabilities', {});
    const entry = (capabilities.data as { projects: Array<Record<string, unknown>> }).projects.find((item) => item.projectId === context.project.id);
    expect(entry).toMatchObject({ recipes: [{ repository: 'acme/api', name: 'test' }] });
    expect(JSON.stringify(entry)).not.toContain(DIGEST);
  });

  it('refuses another principal\'s project, a wider preset, and a workspace of another project', async () => {
    const { service, call, project, environment, dispatch } = withManager();
    await call('project_defaults_set', { projectId: project.id, expectedGeneration: 0, defaults: projectDefaults(environment.id), confirmEnvironmentInjection: true });
    await expect(service.execute(intruder, 'agent_spawn', { projectId: project.id, prompt: 'Hello there.', proxyOperations: ['files_read'], idempotencyKey: 'intruder-spawn' }))
      .rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(service.execute(owner, 'agent_spawn', { projectId: project.id, prompt: 'Hello there.', proxyOperations: ['files_read'], idempotencyKey: 'wide-spawn', preset: 'full-autonomy' }))
      .rejects.toMatchObject({ code: 'FORBIDDEN' });
    const plain = await service.execute(owner, 'workspace_open', { repositoryUrl: 'https://github.com/acme/api', networkProfile: 'network-none', idempotencyKey: 'plain-spawn-open' });
    await expect(service.execute(owner, 'agent_spawn', {
      projectId: project.id, workspaceId: (plain.data as { workspaceId: string }).workspaceId, prompt: 'Hello there.', proxyOperations: ['files_read'], idempotencyKey: 'foreign-spawn'
    })).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(dispatch).not.toHaveBeenCalled();
  });
});
