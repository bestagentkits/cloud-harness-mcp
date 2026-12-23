import { createServer, type Server } from 'node:http';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Client, StreamableHTTPClientTransport, type CallToolResult } from '@modelcontextprotocol/client';
import {
  DEFAULT_RUNNER_AGENT_LIMITS,
  type AgentModelApiMode,
  type ApiConfig,
  type RunnerConfig
} from '@cloud-harness/contracts';
import { createApiApp, type ApiRuntime } from '../../apps/api/src/app.js';
import { createRunnerApp } from '../../apps/runner/src/app.js';
import { DockerAgentGatewayControl } from '../../apps/runner/src/agent-gateway-control.js';
import { AgentStateRepository } from '../../apps/runner/src/agent-state-repository.js';
import { ArtifactStore } from '../../apps/runner/src/artifact-store.js';
import { DashboardControlService } from '../../apps/runner/src/dashboard-control-service.js';
import { inspectContainer, removeContainer, runDocker } from '../../apps/runner/src/docker-engine.js';
import { MetadataStore } from '../../apps/runner/src/metadata-store.js';
import { ModelProfileStateRepository } from '../../apps/runner/src/model-profile-state-repository.js';
import { SecretKeyring } from '../../apps/runner/src/secret-keyring.js';
import { StateStore } from '../../apps/runner/src/state-store.js';
import { WorkspaceService } from '../../apps/runner/src/workspace-service.js';
import {
  dockerLogs,
  dockerGithubNetworkIssue,
  dockerPrerequisiteIssue,
  requireDockerPrerequisites,
  startGatewayTestStack,
  stopGatewayTestStack,
  waitFor,
  type GatewayTestStack
} from '../agent-docker-test-support.js';

const prerequisiteIssue = dockerPrerequisiteIssue([
  'cloud-harness-agent:local',
  'cloud-harness-executor:local',
  'cloud-harness-model-gateway:local'
]) ?? dockerGithubNetworkIssue('cloud-harness-executor:local');
requireDockerPrerequisites(prerequisiteIssue);
const bearer = 'pi-agent-e2e-bearer-token-that-is-longer-than-32-characters';
const serviceToken = 'pi-agent-e2e-runner-token-that-is-longer-than-32-characters';
const UNATTESTED_DEPENDENCY_NETWORK = 'ch-pi-e2e-unattested-egress';
const terminalAgentStatuses: Record<string, true> = {
  SUCCEEDED: true,
  FAILED: true,
  CANCELLED: true,
  TIMED_OUT: true,
  LIMIT_EXCEEDED: true,
  INTERRUPTED: true
};
let ownerId = 'owner';
const activeWorkspaceIds = new Set<string>();
/** The agents the runner asked the model gateway to issue a lease for, recorded before each issue call. */
const leaseIssuedFor: string[] = [];
let directory: string;
let stack: GatewayTestStack;
let store: StateStore;
let metadata: MetadataStore;
let runnerUrl: string;
let service: WorkspaceService;
let repository: AgentStateRepository;
let runnerServer: Server;
let apiServer: Server;
let apiRuntime: ApiRuntime;
let client: Client;

beforeAll(async () => {
  if (prerequisiteIssue) return;
  stack = startGatewayTestStack('ch-pi-e2e');
  directory = mkdtempSync(join(tmpdir(), 'cloud-harness-pi-e2e-'));
  const limits = { ...DEFAULT_RUNNER_AGENT_LIMITS, cancellationGraceMs: 1_000 };
  const runnerConfig: RunnerConfig = {
    host: '127.0.0.1',
    port: 3001,
    serviceToken,
    jobsRoot: join(directory, 'jobs'),
    stateDb: join(directory, 'state', 'state.db'),
    executorImage: 'cloud-harness-executor:local',
    allowedGitHosts: ['github.com'],
    networkProfile: 'network-none',
    // No such network exists, so a dependency-access record can never attest its egress path here.
    dependencyNetworkName: UNATTESTED_DEPENDENCY_NETWORK,
    wallTtlSeconds: 300,
    idleTtlSeconds: 180,
    maxOutputBytes: 262_144,
    minFreeBytes: 104_857_600,
    maxWorkspaceBytes: 536_870_912,
    reaperIntervalSeconds: 30,
    agents: {
      image: 'cloud-harness-agent:local',
      networkMode: 'none',
      gatewayUrl: 'http://model-gateway:3210',
      profiles: [{
        id: 'fake-test-only',
        displayName: 'Deterministic fake provider',
        provider: 'fake',
        model: 'fake-model',
        inputMicrosPerMillionTokens: 1_000,
        outputMicrosPerMillionTokens: 2_000,
        maxInputTokens: 65_536,
        maxOutputTokens: 1_024,
        maxCostMicros: 1_000_000,
        maxProxyOperations: ['files_write', 'files_apply_patch']
      }],
      limits
    },
    agentTraces: { enabled: true, retentionDays: 14, maxSpansPerTrace: 2_000, maxTracesPerPrincipal: 5_000, previewBytes: 0 }
  };
  store = new StateStore(runnerConfig.stateDb);
  ownerId = store.resolvePrincipal({ kind: 'owner', ownerId: 'owner' });
  repository = new AgentStateRepository(store.database, limits, store.instanceId());
  const gateway = new DockerAgentGatewayControl(stack.gatewayContainer);
  const issueLease = gateway.issue.bind(gateway);
  gateway.issue = async (input) => {
    leaseIssuedFor.push(input.agentId);
    return await issueLease(input);
  };
  // Wired as the runner's entry point wires them, so a profile saved through the Dashboard operations
  // reaches the gateway snapshot and the agent spawns that read it.
  const keyring = new SecretKeyring(1, [{ version: 1, key: randomBytes(32) }]);
  metadata = new MetadataStore(runnerConfig.stateDb, keyring);
  const modelProfiles = new ModelProfileStateRepository(store.database, keyring);
  const artifacts = new ArtifactStore(store.database, {
    root: join(directory, 'artifacts'), maxArtifactBytes: 1_048_576, maxPrincipalBytes: 4_194_304,
    defaultRetentionMs: 3_600_000, maxRetentionMs: 7_200_000
  });
  service = new WorkspaceService(runnerConfig, store, metadata, undefined, undefined, artifacts, { gateway, modelProfiles });
  const controls = new DashboardControlService(
    runnerConfig, store, metadata, artifacts, service, undefined, undefined, modelProfiles, gateway, keyring
  );
  await service.start();
  runnerServer = createServer(createRunnerApp(runnerConfig, service, controls));
  const runnerPort = await listen(runnerServer);
  runnerUrl = `http://127.0.0.1:${runnerPort}`;
  const apiConfig: ApiConfig = {
    host: '127.0.0.1',
    port: 3000,
    ownerId,
    bearerToken: bearer,
    runnerUrl,
    runnerToken: serviceToken,
    publicHosts: ['127.0.0.1'],
    allowedOrigins: [],
    requestTimeoutMs: 120_000,
    maxBodyBytes: 262_144,
    mcpGatewayTimeoutMs: 30_000,
    mcpGatewayMaxResponseBytes: 262_144,
    mcpGatewayMaxToolsPerServer: 500,
    mcpGatewayMaxSchemaBytes: 65_536,
    mcpGatewayMaxCatalogBytes: 2_097_152,
    mcpGatewayMaxTraceRows: 20_000,
    mcpGatewayMaxConnections: 32,
    mcpGatewayAllowInsecureHttp: false,
    mcpGatewayAllowPrivateEndpoints: false
  };
  apiRuntime = createApiApp(apiConfig);
  apiServer = createServer(apiRuntime.app);
  const apiPort = await listen(apiServer);
  client = new Client({ name: 'cloud-harness-pi-agent-e2e', version: '1.0.0' }, {
    versionNegotiation: { mode: { pin: '2026-07-28' } }
  });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${apiPort}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${bearer}` } }
  }));
}, 60_000);

afterEach(closeActiveWorkspaces, 120_000);

afterAll(async () => {
  await closeActiveWorkspaces();
  if (client) await client.close().catch(() => undefined);
  if (apiRuntime) await apiRuntime.close();
  if (service) await service.stop();
  if (store && stack) await forceRemoveAgentResources(store.instanceId(), stack.gatewayContainer);
  if (metadata) metadata.database.close();
  if (store) store.close();
  await Promise.all([
    closeServer(apiServer),
    closeServer(runnerServer)
  ]);
  if (directory) {
    try {
      rmSync(directory, { recursive: true, force: true });
    } catch {
      await runDocker([
        'run', '--rm', '--network', 'none', '--user', '0:0',
        '--volume', `${directory}:/target`,
        '--entrypoint', '/bin/sh', 'cloud-harness-executor:local',
        '-c', 'rm -rf /target/*'
      ]).catch(() => undefined);
      try { rmSync(directory, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
  if (stack) stopGatewayTestStack(stack);
}, 120_000);

describe.skipIf(Boolean(prerequisiteIssue))('actual Pi agent through MCP and the private runner', () => {
  it('edits only through allowed proxy tools and covers all six public operations with terminal cleanup', async () => {
    const workspaceId = await openWorkspace('pi-agent-network-none', 'network-none');
    const spawnInput = {
      workspaceId,
      prompt: 'Write then edit pi-agent-proof.txt exactly as requested using only the granted tools.',
      idempotencyKey: 'pi-agent-success',
      profileId: 'fake-test-only',
      proxyOperations: ['files_write', 'files_apply_patch'],
      ttlSeconds: 120,
      maxOutputBytes: 262_144,
      maxInputTokens: 65_536,
      maxOutputTokens: 1_024,
      maxCostMicros: 1_000_000
    };
    const spawned = await call('agent_spawn', spawnInput);
    const agentId = spawned.data.agentId as string;
    expect(spawned.data.replayed).toBe(false);
    const replayed = await call('agent_spawn', spawnInput);
    expect(replayed.data).toMatchObject({ agentId, replayed: true });

    const lookup = await call('agent_status', { workspaceId, idempotencyKey: spawnInput.idempotencyKey });
    expect(lookup.data.agentId).toBe(agentId);
    await waitFor(
      () => repository.findAgent(ownerId, workspaceId, agentId),
      (record) => record !== undefined && terminalAgentStatuses[record.status] === true,
      90_000
    );
    const terminal = (await call('agent_status', { workspaceId, agentId })).data;
    expect(terminal.status, JSON.stringify({
      terminal,
      gatewayLogs: dockerLogs(stack.gatewayContainer),
      providerLogs: dockerLogs(stack.providerContainer)
    })).toBe('SUCCEEDED');
    expect(terminal).toMatchObject({
      proxyOperations: ['files_write', 'files_apply_patch'],
      outcomeUnknown: false
    });

    const events: unknown[] = [];
    let cursor = '0';
    let hasMore = true;
    for (let pageNumber = 0; pageNumber < 50 && hasMore; pageNumber += 1) {
      const page = await call('agent_logs', { workspaceId, agentId, cursor, limitBytes: 1_024 });
      events.push(...(page.data.events as unknown[]));
      const nextCursor = page.data.nextCursor as string;
      expect(Number(nextCursor)).toBeGreaterThanOrEqual(Number(cursor));
      cursor = nextCursor;
      hasMore = page.data.hasMore as boolean;
    }
    expect(hasMore).toBe(false);
    expect(events.length).toBeGreaterThan(0);
    const serializedEvents = JSON.stringify(events);
    expect(serializedEvents).toContain('files_write');
    expect(serializedEvents).toContain('files_apply_patch');
    expect(serializedEvents).not.toContain('must-not-cross-gateway');
    const emptyTail = await call('agent_logs', { workspaceId, agentId, cursor, limitBytes: 1_024 });
    expect(emptyTail.data.events).toEqual([]);

    const file = await call('files_read', { workspaceId, path: 'pi-agent-proof.txt', offset: 0, limit: 65_536 });
    expect(file.data.content).toBe('edited by actual Pi agent through the proxy\n');
    const providerLogs = dockerLogs(stack.providerContainer);
    expect(providerLogs).toContain('"phase":"write"');
    expect(providerLogs).toContain('"phase":"edit"');
    expect(providerLogs).toContain('"phase":"complete"');
    const listed = await call('agent_list', { workspaceId, limit: 50 });
    expect(JSON.stringify(listed.data.agents)).toContain(agentId);
    const successRecord = repository.findAgent(ownerId, workspaceId, agentId);
    if (!successRecord) throw new Error('successful agent record was not retained');
    await expectAgentResourcesRemoved(successRecord.containerName, successRecord.networkName);

    // The run left exactly one trace whose model and tool spans add up to the agent's usage ledger.
    const traceList = await call('agent_traces_list', { agentId, limit: 10 });
    expect(traceList.data.traces).toHaveLength(1);
    const traceId = traceList.data.traces[0].traceId as string;
    const trace = (await call('agent_trace_get', { traceId })).data.trace;
    expect(trace).toMatchObject({ agentId, workspaceId, state: 'COMPLETED', profileId: 'fake-test-only', reconciliationStatus: 'reconciled' });
    expect(trace.modelCalls).toBeGreaterThanOrEqual(1);
    expect(trace.toolCalls).toBeGreaterThanOrEqual(2);
    // Tokens must match exactly; cost within the per-call rounding tolerance that `reconciled` already enforces.
    expect(trace.reconciliation.spans.inputTokens).toBe(trace.reconciliation.ledger.inputTokens);
    expect(trace.reconciliation.spans.outputTokens).toBe(trace.reconciliation.ledger.outputTokens);
    expect(trace.reconciliation.ledger).toEqual({
      inputTokens: terminal.usage.inputTokens, outputTokens: terminal.usage.outputTokens, costMicros: terminal.usage.costMicros
    });
    const traceSpans = (await call('agent_trace_spans', { traceId, limit: 500 })).data.spans as Array<{ kind: string; name: string }>;
    const spanKinds = new Set(traceSpans.map((span) => span.kind));
    expect(spanKinds).toContain('model_call');
    expect(spanKinds).toContain('tool_call');
    expect(JSON.stringify(traceSpans)).not.toContain('edited by actual Pi agent');

    const held = await call('agent_spawn', {
      ...spawnInput,
      prompt: '[FAKE_PROVIDER_HOLD] Wait for owner steering until cancelled.',
      idempotencyKey: 'pi-agent-cancel'
    });
    const heldAgentId = held.data.agentId as string;
    const heldStatus = await waitFor(
      () => repository.findAgent(ownerId, workspaceId, heldAgentId)?.status,
      (status) => status !== undefined && status !== 'SPAWNING',
      20_000
    );
    expect(heldStatus).toBe('RUNNING');
    await waitFor(
      () => dockerLogs(stack.providerContainer),
      (logs) => logs.includes('"event":"fake-provider-request","phase":"hold"'),
      10_000
    );
    const messageInput = {
      workspaceId,
      agentId: heldAgentId,
      idempotencyKey: 'pi-agent-steer',
      mode: 'steer',
      message: 'Keep the deterministic file unchanged.'
    };
    const message = await call('agent_message', messageInput);
    // The state is a receipt the engine moves forward: a replay reports where it stands now, never earlier.
    const progression = ['SENT', 'ACKNOWLEDGED', 'APPLIED'];
    expect(message.data).toMatchObject({ agentId: heldAgentId, replayed: false });
    const firstState = (message.data as { state: string }).state;
    expect(progression).toContain(firstState);
    const messageReplay = await call('agent_message', messageInput);
    expect(messageReplay.data).toMatchObject({ agentId: heldAgentId, replayed: true });
    const replayState = (messageReplay.data as { state: string }).state;
    expect(progression).toContain(replayState);
    expect(progression.indexOf(replayState)).toBeGreaterThanOrEqual(progression.indexOf(firstState));
    expect(JSON.stringify((await call('agent_list', { workspaceId, status: 'RUNNING', limit: 50 })).data.agents)).toContain(heldAgentId);
    const cancelled = await call('agent_cancel', { workspaceId, agentId: heldAgentId });
    expect(cancelled.data).toMatchObject({ agentId: heldAgentId, status: 'CANCELLED' });
    await waitFor(
      () => dockerLogs(stack.providerContainer),
      (logs) => logs.includes('"event":"fake-provider-close","phase":"hold"'),
      10_000
    );
    const cancelledRecord = repository.findAgent(ownerId, workspaceId, heldAgentId);
    if (!cancelledRecord) throw new Error('cancelled agent record was not retained');
    await expectAgentResourcesRemoved(cancelledRecord.containerName, cancelledRecord.networkName);
    const cancelledTraces = (await call('agent_traces_list', { agentId: heldAgentId, limit: 10 })).data.traces;
    expect(cancelledTraces).toEqual([expect.objectContaining({ state: 'CANCELLED', coverage: 'partial' })]);

    const providerRequestsBeforeBudgetStop = fakeProviderRequestCount();
    const budgetStopped = await call('agent_spawn', {
      ...spawnInput,
      prompt: 'This request must stop at the gateway budget gate.',
      idempotencyKey: 'pi-agent-zero-budget',
      maxCostMicros: 0
    });
    const budgetAgentId = budgetStopped.data.agentId as string;
    await waitFor(
      () => repository.findAgent(ownerId, workspaceId, budgetAgentId),
      (record) => record !== undefined && terminalAgentStatuses[record.status] === true,
      30_000
    );
    const budgetTerminal = (await call('agent_status', { workspaceId, agentId: budgetAgentId })).data;
    expect(budgetTerminal.status).toBe('LIMIT_EXCEEDED');
    expect(budgetTerminal.usage).toMatchObject({ inputTokens: 0, outputTokens: 0, costMicros: 0 });
    expect(fakeProviderRequestCount()).toBe(providerRequestsBeforeBudgetStop);
    const budgetRecord = repository.findAgent(ownerId, workspaceId, budgetAgentId);
    if (!budgetRecord) throw new Error('budget-stopped agent record was not retained');
    await expectAgentResourcesRemoved(budgetRecord.containerName, budgetRecord.networkName);

    const workspaceRecord = store.byId(workspaceId);
    if (!workspaceRecord?.containerName) throw new Error('workspace container record is unavailable');
    await call('workspace_close', { workspaceId });
    activeWorkspaceIds.delete(workspaceId);
    expect(await inspectContainer(workspaceRecord.containerName)).toBeUndefined();
    expect(existsSync(workspaceRecord.workspacePath)).toBe(false);
  }, 180_000);

  it('fails an agent closed on a dependency-access workspace without attested egress, before creating agent resources', async () => {
    const workspaceId = await openWorkspace('pi-agent-unattested-egress', 'network-none');
    // An admissible lockfile with no dependencies, so phase one reaches the egress attestation.
    await call('files_write', {
      workspaceId,
      path: 'package-lock.json',
      content: `${JSON.stringify({ name: 'fixture', lockfileVersion: 3, requires: true, packages: { '': { name: 'fixture' } } })}\n`
    });
    // The record claims dependency-access, but no dependency network exists to attest.
    store.database.prepare("UPDATE workspaces SET network_profile='dependency-access' WHERE id=?").run(workspaceId);
    const workspaceRecord = store.byId(workspaceId);
    if (!workspaceRecord?.containerName) throw new Error('workspace container record is unavailable');
    const workspaceContainers = async () => {
      const listed = await runDocker(['ps', '-a', '--filter', `label=cloud-harness.workspace=${workspaceId}`, '--format', '{{.Names}}']);
      expect(listed.exitCode, listed.stderr).toBe(0);
      return listed.stdout.split('\n').filter((name) => name !== '' && name !== workspaceRecord.containerName).sort();
    };
    expect(await agentResourceInventory(workspaceId)).toEqual({ containers: [], networks: [] });
    expect(await workspaceContainers()).toEqual([]);
    const providerRequestsBefore = fakeProviderRequestCount();
    const result = await client.callTool({
      name: 'agent_spawn',
      arguments: {
        workspaceId,
        prompt: 'must not launch',
        idempotencyKey: 'pi-agent-unattested-egress-spawn',
        profileId: 'fake-test-only',
        proxyOperations: ['files_write'],
        ttlSeconds: 30,
        maxOutputBytes: 262_144,
        maxInputTokens: 65_536,
        maxOutputTokens: 1_024,
        maxCostMicros: 1_000_000,
        dependencyBootstrap: 'lockfile'
      }
    });
    const missingNetwork = `dedicated bridge network '${UNATTESTED_DEPENDENCY_NETWORK}' is not found`;
    if (result.isError) {
      // The reaper attests dependency-access workspaces too, and may quarantine this one before the spawn.
      expect(result.structuredContent).toMatchObject({ error: { code: 'DEPENDENCY_EGRESS_UNAVAILABLE' } });
    } else {
      const agentId = (result.structuredContent as Record<string, any>).data.agentId as string;
      await waitFor(
        () => repository.findAgent(ownerId, workspaceId, agentId),
        (record) => record !== undefined && terminalAgentStatuses[record.status] === true,
        30_000
      );
      const terminal = (await call('agent_status', { workspaceId, agentId })).data;
      expect(terminal.status).toBe('FAILED');
      // The runner never asked the gateway for a lease, and the spend reservation was released uncharged.
      expect(leaseIssuedFor).not.toContain(agentId);
      expect(terminal.lease).toMatchObject({ state: 'released', chargedMicros: 0 });
      // Phase one attests the egress path before any lease, install helper, sandbox or agent container.
      // A reaper pass that quarantines the workspace first fails the bootstrap fence with the same cause.
      expect([
        `dependency bootstrap failed: dependency-access egress profile is unavailable: ${missingNetwork}`,
        `dependency bootstrap failed: workspace is quarantined due to network security policy drift (host firewall policy drift detected: ${missingNetwork}); use workspace_recover after policy reconciliation or workspace_close`
      ], String(terminal.terminalReason)).toContain(terminal.terminalReason);
    }
    expect(fakeProviderRequestCount()).toBe(providerRequestsBefore);
    expect(await agentResourceInventory(workspaceId)).toEqual({ containers: [], networks: [] });
    expect(await workspaceContainers()).toEqual([]);
    await call('workspace_close', { workspaceId });
    activeWorkspaceIds.delete(workspaceId);
  }, 60_000);

  it('runs a chat-completions profile created and activated over the Dashboard operations, and refuses its superseded revision', async () => {
    const providerKey = fakeProviderKey();
    const saved = await createDashboardProfile('dashboard-chat', 'chat-completions', providerKey);
    // The Dashboard saves a profile active; disabling and activating it takes the owner's other path to ACTIVE.
    const disabled = await dashboard('model_profile_disable', { profileId: saved.id, expectedGeneration: saved.generation });
    const workspaceId = await openWorkspace('pi-agent-dashboard-chat', 'network-none');
    await expectSpawnRefused(workspaceId, saved.activeRevisionId, 'dashboard-chat-disabled');
    const activated = await dashboard('model_profile_activate', { profileId: saved.id, expectedGeneration: disabled.generation });
    expect(activated).toMatchObject({ id: 'dashboard-chat', status: 'ACTIVE' });

    // An edit pins a new revision. A caller still holding the one it previewed is refused, not moved to the new one.
    const edited = await dashboard('model_profile_update', {
      profileId: saved.id, expectedGeneration: activated.generation, limits: { maxInputTokens: 60_000, maxOutputTokens: 1_024, maxCostMicros: 1_000_000 }
    });
    expect(edited.activeRevisionId).not.toBe(activated.activeRevisionId);
    await expectSpawnRefused(workspaceId, activated.activeRevisionId, 'dashboard-chat-superseded');

    await runDashboardProfile(workspaceId, edited.activeRevisionId, 'dashboard-chat', 'chat-completions', providerKey);
    await call('workspace_close', { workspaceId });
    activeWorkspaceIds.delete(workspaceId);
  }, 180_000);

  it('runs a responses profile through real Pi', async () => {
    const providerKey = fakeProviderKey();
    const saved = await createDashboardProfile('dashboard-responses', 'responses', providerKey);
    const workspaceId = await openWorkspace('pi-agent-dashboard-responses', 'network-none');
    await runDashboardProfile(workspaceId, saved.activeRevisionId, 'dashboard-responses', 'responses', providerKey);
    await call('workspace_close', { workspaceId });
    activeWorkspaceIds.delete(workspaceId);
  }, 180_000);
});

type SavedProfile = { id: string; status: string; generation: number; activeRevisionId: string };

/** Sends one operation over the runner's internal endpoint, exactly as the Dashboard BFF does. */
async function dashboard(operation: string, input: Record<string, unknown>): Promise<SavedProfile> {
  const response = await fetch(`${runnerUrl}/v1/internal/dashboard-operations`, {
    method: 'POST',
    headers: { authorization: `Bearer ${serviceToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ version: 2, principal: { kind: 'owner', ownerId }, operation, input })
  });
  const result = await response.json() as { ok: boolean; data: SavedProfile };
  expect(result.ok, `${operation}: ${JSON.stringify(result)}`).toBe(true);
  return result.data;
}

/** The credential the fake provider accepts; the Dashboard stores it like any provider key. */
function fakeProviderKey(): string {
  return readFileSync(resolve('.cloud-harness-test-fixtures/model-gateway/provider-api-key'), 'utf8').trim();
}

async function createDashboardProfile(profileId: string, apiMode: AgentModelApiMode, apiKey: string): Promise<SavedProfile> {
  const credential = await dashboard('model_credential_create', { label: `Fake provider ${apiMode}`, provider: 'custom', apiKey });
  const saved = await dashboard('model_profile_create', {
    profileId, displayName: `Fake ${apiMode}`, credentialId: credential.id, model: 'fake-model', apiMode,
    customUpstreamUrl: `https://fake-provider/v1/${apiMode === 'responses' ? 'responses' : 'chat/completions'}`,
    pricing: { inputMicrosPerMillionTokens: 1_000, outputMicrosPerMillionTokens: 2_000 },
    limits: { maxInputTokens: 65_536, maxOutputTokens: 1_024, maxCostMicros: 1_000_000 },
    maxProxyOperations: ['files_write', 'files_apply_patch']
  });
  expect(saved).toMatchObject({ id: profileId, status: 'ACTIVE' });
  expect(JSON.stringify([credential, saved])).not.toContain(apiKey);
  return saved;
}

function dashboardSpawnInput(workspaceId: string, profileId: string, idempotencyKey: string): Record<string, unknown> {
  return {
    workspaceId, profileId, idempotencyKey,
    prompt: 'Write then edit pi-agent-proof.txt exactly as requested using only the granted tools.',
    proxyOperations: ['files_write', 'files_apply_patch'],
    ttlSeconds: 120, maxOutputBytes: 262_144, maxInputTokens: 60_000, maxOutputTokens: 1_024, maxCostMicros: 1_000_000
  };
}

async function expectSpawnRefused(workspaceId: string, revisionId: string, idempotencyKey: string): Promise<void> {
  const requestsBefore = fakeProviderRequestCount();
  const refused = await client.callTool({ name: 'agent_spawn', arguments: dashboardSpawnInput(workspaceId, revisionId, idempotencyKey) });
  expect(refused.isError).toBe(true);
  expect(refused.structuredContent).toMatchObject({ error: { code: 'INVALID_INPUT', message: 'unknown agent model profile' } });
  expect(fakeProviderRequestCount()).toBe(requestsBefore);
}

/** Spawns real Pi from a pinned revision and checks its edit, its route, and that the provider key never left the gateway. */
async function runDashboardProfile(
  workspaceId: string, revisionId: string, idempotencyKey: string, apiMode: AgentModelApiMode, providerKey: string
): Promise<void> {
  await expectNoProviderEgress();
  const requestsBefore = fakeProviderRequests().length;
  const spawned = await call('agent_spawn', dashboardSpawnInput(workspaceId, revisionId, idempotencyKey));
  const agentId = spawned.data.agentId as string;
  const record = await waitFor(
    () => repository.findAgent(ownerId, workspaceId, agentId),
    (current) => current !== undefined && terminalAgentStatuses[current.status] === true,
    90_000
  );
  const terminal = (await call('agent_status', { workspaceId, agentId })).data;
  const logs = await call('agent_logs', { workspaceId, agentId, cursor: '0', limitBytes: 65_536 });
  const containerLogs = [dockerLogs(stack.gatewayContainer), dockerLogs(stack.providerContainer)];
  expect(terminal.status, JSON.stringify({ terminal, logs: logs.data, containerLogs })).toBe('SUCCEEDED');
  expect(record?.profileId).toBe(revisionId);
  expect(terminal.usage).toMatchObject({ inputTokens: 9, outputTokens: 3 });

  const file = await call('files_read', { workspaceId, path: 'pi-agent-proof.txt', offset: 0, limit: 65_536 });
  expect(file.data.content).toBe('edited by actual Pi agent through the proxy\n');
  expect(fakeProviderRequests().slice(requestsBefore)).toEqual(['write', 'edit', 'complete'].map((phase) => ({
    event: 'fake-provider-request', phase, api: apiMode
  })));

  const traceList = await call('agent_traces_list', { agentId, limit: 10 });
  const spans = await call('agent_trace_spans', { traceId: traceList.data.traces[0].traceId as string, limit: 500 });
  const observable = JSON.stringify([terminal, logs.data, traceList.data, spans.data, containerLogs]);
  expect(observable).not.toContain(providerKey);
  expect(observable).not.toContain('must-not-cross-gateway');
  if (!record) throw new Error('agent record was not retained');
  await expectAgentResourcesRemoved(record.containerName, record.networkName);
}

/** The gateway and the fake provider sit only on internal networks, so no real provider is reachable. */
async function expectNoProviderEgress(): Promise<void> {
  for (const container of [stack.gatewayContainer, stack.providerContainer]) {
    const listed = await runDocker(['inspect', '--format', '{{range $name, $network := .NetworkSettings.Networks}}{{println $name}}{{end}}', container]);
    const names = listed.stdout.split('\n').map((name) => name.trim()).filter(Boolean);
    expect(names.length, listed.stderr).toBeGreaterThan(0);
    for (const name of names) {
      const network = await runDocker(['network', 'inspect', '--format', '{{.Internal}}', name]);
      expect(network.stdout.trim(), `${name}: ${network.stderr}`).toBe('true');
    }
  }
}

async function closeActiveWorkspaces(): Promise<void> {
  if (!service) return;
  for (const workspaceId of [...activeWorkspaceIds]) {
    const record = store?.byId(workspaceId);
    try {
      await service.close(ownerId, workspaceId);
    } catch {
      if (record?.containerName) await removeContainer(record.containerName).catch(() => undefined);
      if (record?.workspacePath) {
        try {
          rmSync(record.workspacePath, { recursive: true, force: true });
        } catch {
          await runDocker([
            'run', '--rm', '--network', 'none', '--user', '0:0',
            '--volume', `${record.workspacePath}:/target`,
            '--entrypoint', '/bin/sh', 'cloud-harness-executor:local',
            '-c', 'rm -rf /target/*'
          ]).catch(() => undefined);
        }
      }
    } finally {
      activeWorkspaceIds.delete(workspaceId);
    }
  }
}

async function openWorkspace(idempotencyKey: string, networkProfile: 'network-none' = 'network-none'): Promise<string> {
  const opened = await call('workspace_open', {
    repositoryUrl: 'https://github.com/bestagentkits/cloud-harness-mcp.git',
    ref: 'test-fixture-v1',
    idempotencyKey,
    networkProfile
  });
  const workspaceId = opened.data.workspaceId as string;
  activeWorkspaceIds.add(workspaceId);
  return workspaceId;
}

async function listen(server: Server): Promise<number> {
  const { promise, resolve } = Promise.withResolvers<void>();
  server.listen(0, '127.0.0.1', resolve);
  await promise;
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('server failed to listen');
  return address.port;
}

async function closeServer(server: Server | undefined): Promise<void> {
  if (!server) return;
  const { promise, resolve } = Promise.withResolvers<void>();
  server.close(() => resolve());
  await promise;
}

async function call(name: string, args: Record<string, unknown> = {}): Promise<Record<string, any>> {
  return structured(await client.callTool({ name, arguments: args }));
}

function structured(result: CallToolResult): Record<string, any> {
  expect(result.isError, JSON.stringify(result.structuredContent)).toBe(false);
  return result.structuredContent as Record<string, any>;
}

async function expectAgentResourcesRemoved(containerName: string, networkName: string): Promise<void> {
  expect(await inspectContainer(containerName)).toBeUndefined();
  expect((await runDocker(['network', 'inspect', networkName], { timeoutMs: 10_000, maxBytes: 4_096 })).exitCode).not.toBe(0);
}

function fakeProviderRequests(): Array<Record<string, unknown>> {
  return dockerLogs(stack.providerContainer).split('\n')
    .filter((line) => line.includes('"event":"fake-provider-request"'))
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function fakeProviderRequestCount(): number {
  return fakeProviderRequests().length;
}

// Scoped to one workspace: other suites run in parallel on the same Docker host, and their agent
// resources must not appear in this inventory.
async function agentResourceInventory(workspaceId: string): Promise<{ containers: string[]; networks: string[] }> {
  const workspaceLabel = `label=cloud-harness.workspace=${workspaceId}`;
  const [containers, networks] = await Promise.all([
    runDocker(['ps', '-a', '--filter', 'label=cloud-harness.agent-container=true', '--filter', workspaceLabel, '--format', '{{.Names}}']),
    runDocker(['network', 'ls', '--filter', 'label=cloud-harness.agent-network=true', '--filter', workspaceLabel, '--format', '{{.Name}}'])
  ]);
  expect(containers.exitCode, containers.stderr).toBe(0);
  expect(networks.exitCode, networks.stderr).toBe(0);
  return {
    containers: containers.stdout.split('\n').filter(Boolean).sort(),
    networks: networks.stdout.split('\n').filter(Boolean).sort()
  };
}

async function forceRemoveAgentResources(instanceId: string, gatewayContainer: string): Promise<void> {
  const containers = await runDocker([
    'ps', '-a',
    '--filter', 'label=cloud-harness.agent-container=true',
    '--filter', `label=cloud-harness.instance=${instanceId}`,
    '--format', '{{.Names}}'
  ]);
  for (const container of containers.stdout.split('\n').filter(Boolean)) {
    await runDocker(['rm', '--force', container], { timeoutMs: 10_000, maxBytes: 4_096 });
  }
  const networks = await runDocker([
    'network', 'ls',
    '--filter', 'label=cloud-harness.agent-network=true',
    '--filter', `label=cloud-harness.instance=${instanceId}`,
    '--format', '{{.Name}}'
  ]);
  for (const network of networks.stdout.split('\n').filter(Boolean)) {
    await runDocker(['network', 'disconnect', '--force', network, gatewayContainer], { timeoutMs: 10_000, maxBytes: 4_096 });
    await runDocker(['network', 'rm', network], { timeoutMs: 10_000, maxBytes: 4_096 });
  }
}
