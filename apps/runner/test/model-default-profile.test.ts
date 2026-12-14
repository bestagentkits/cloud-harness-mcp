import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AgentModelDefaultProfileSchema,
  HarnessError,
  ModelProfileIdSchema,
  type MetadataRunnerRequest,
  type RunnerConfig,
  type RunnerResponse
} from '@cloud-harness/contracts';
import { ArtifactStore } from '../src/artifact-store.js';
import { DashboardControlService } from '../src/dashboard-control-service.js';
import { MetadataStore } from '../src/metadata-store.js';
import { ModelProfileStateRepository } from '../src/model-profile-state-repository.js';
import type { WorkspaceService } from '../src/workspace-service.js';
import { SecretKeyring } from '../src/secret-keyring.js';
import { StateStore } from '../src/state-store.js';

const LIMITS = { maxInputTokens: 10_000, maxOutputTokens: 2_000, maxCostMicros: 50_000 };

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'model-default-profile-'));
  const databasePath = join(root, 'state.db');
  const principals = new StateStore(databasePath);
  const keyring = new SecretKeyring(1, [{ version: 1, key: randomBytes(32) }]);
  const metadata = new MetadataStore(databasePath, keyring);
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  cleanups.push(() => { metadata.database.close(); principals.close(); });
  const artifacts = new ArtifactStore(principals.database, {
    root: join(root, 'artifacts'), maxArtifactBytes: 1024, maxPrincipalBytes: 4096, defaultRetentionMs: 60_000, maxRetentionMs: 120_000
  });
  const repo = new ModelProfileStateRepository(principals.database, keyring);
  const controls = new DashboardControlService(
    { artifactRetentionSeconds: 60 } as RunnerConfig, principals, metadata, artifacts, {} as WorkspaceService,
    undefined, undefined, repo, undefined, keyring
  );
  const owner = { kind: 'external' as const, issuer: 'https://access.example.com', subject: 'operator-a' };
  const other = { kind: 'external' as const, issuer: 'https://access.example.com', subject: 'operator-b' };
  const call = async (operation: MetadataRunnerRequest['operation'], input: Record<string, unknown>, principal = owner): Promise<RunnerResponse> =>
    await controls.execute({ version: 2, principal, operation, input } as MetadataRunnerRequest);
  const createProfile = async (profileId: string, principal = owner) => {
    const credential = (await call('model_credential_create', { label: `Key ${profileId}`, provider: 'openai', apiKey: `sk-${profileId}-secret` }, principal)).data as { id: string };
    return (await call('model_profile_create', {
      profileId, displayName: profileId, credentialId: credential.id, model: 'gpt-5.2-codex', apiMode: 'chat-completions',
      pricing: { inputMicrosPerMillionTokens: 1_000, outputMicrosPerMillionTokens: 2_000 }, limits: LIMITS, maxProxyOperations: ['files_read']
    }, principal)).data as { id: string; generation: number; status: string };
  };
  return { repo, principals, call, createProfile, owner, other };
}

async function expectRefusal(promise: Promise<unknown>, code: string): Promise<void> {
  await expect(promise).rejects.toSatisfy((error: unknown) => error instanceof HarnessError && error.code === code);
}

describe('default model profile', () => {
  it('starts unset, is set and cleared under its generation, and is audited with ids only', async () => {
    const { call, createProfile } = setup();
    expect(AgentModelDefaultProfileSchema.parse((await call('model_default_profile_get', {})).data)).toEqual({ profileId: null, generation: 0, updatedAt: null });
    const profile = await createProfile('coding-fast');

    const set = AgentModelDefaultProfileSchema.parse((await call('model_default_profile_set', { profileId: profile.id, expectedGeneration: 0 })).data);
    expect(set).toMatchObject({ profileId: 'coding-fast', generation: 1 });
    await expectRefusal(call('model_default_profile_set', { profileId: null, expectedGeneration: 0 }), 'CONFLICT');
    const cleared = AgentModelDefaultProfileSchema.parse((await call('model_default_profile_set', { profileId: null, expectedGeneration: 1 })).data);
    expect(cleared).toMatchObject({ profileId: null, generation: 2 });

    const events = ((await call('audit_list', {})).data as { events: Array<{ action: string; subjectType: string; details: Record<string, unknown> }> }).events
      .filter((event) => event.subjectType === 'model_default_profile');
    expect(events.map((event) => event.action).sort()).toEqual(['model_default_profile.cleared', 'model_default_profile.set']);
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain('sk-coding-fast-secret');
    expect(serialized).not.toContain('operator-a');
  });

  it('accepts only an active profile the principal owns', async () => {
    const { call, createProfile } = setup();
    await expectRefusal(call('model_default_profile_set', { profileId: 'no-such-profile', expectedGeneration: 0 }), 'NOT_FOUND');
    const profile = await createProfile('mine');
    await call('model_profile_disable', { profileId: profile.id, expectedGeneration: profile.generation });
    await expectRefusal(call('model_default_profile_set', { profileId: profile.id, expectedGeneration: 0 }), 'INVALID_INPUT');
  });

  it('keeps each principal\'s default separate and refuses another principal\'s profile', async () => {
    const { call, createProfile, other } = setup();
    const mine = await createProfile('shared-name-a');
    await call('model_default_profile_set', { profileId: mine.id, expectedGeneration: 0 });
    expect(((await call('model_default_profile_get', {}, other)).data as { profileId: string | null }).profileId).toBeNull();
    await expectRefusal(call('model_default_profile_set', { profileId: mine.id, expectedGeneration: 0 }, other), 'NOT_FOUND');
  });

  it('stops being the default when its profile is deleted', () => {
    const { repo, principals } = setup();
    const principal = principals.resolvePrincipal({ kind: 'owner', ownerId: 'user-1' });
    const credential = repo.createCredential(principal, { label: 'Key', provider: 'openai', apiKey: 'sk-delete' });
    const profile = repo.createProfile(principal, {
      profileId: ModelProfileIdSchema.parse('to-delete'), displayName: 'To delete', credentialId: credential.id, model: 'gpt-5.2-codex',
      apiMode: 'chat-completions', pricing: { inputMicrosPerMillionTokens: 1, outputMicrosPerMillionTokens: 2 }, limits: LIMITS,
      maxProxyOperations: ['files_read']
    });
    repo.setDefaultProfile(principal, profile.id, 0);
    repo.deleteProfile(principal, profile.id, profile.generation);
    expect(repo.getDefaultProfile(principal)).toMatchObject({ profileId: null, generation: 2 });
  });

  it('audits the cleared default when the Dashboard deletes its profile, and only then', async () => {
    const { call, createProfile } = setup();
    const chosen = await createProfile('default-to-delete');
    const bystander = await createProfile('not-the-default');
    await call('model_default_profile_set', { profileId: chosen.id, expectedGeneration: 0 });
    const defaultEvents = async () => ((await call('audit_list', {})).data as {
      events: Array<{ action: string; subjectType: string; subjectId: string; details: Record<string, unknown> }>;
    }).events.filter((event) => event.subjectType === 'model_default_profile');

    await call('model_profile_delete', { profileId: bystander.id, expectedGeneration: bystander.generation });
    expect((await defaultEvents()).map((event) => event.action)).toEqual(['model_default_profile.set']);

    await call('model_profile_delete', { profileId: chosen.id, expectedGeneration: chosen.generation });
    const cleared = (await defaultEvents()).filter((event) => event.action === 'model_default_profile.cleared');
    expect(cleared).toHaveLength(1);
    expect(cleared[0]).toMatchObject({ subjectId: 'default-to-delete', details: { previousProfileId: 'default-to-delete' } });
    expect(cleared[0]!.details).not.toHaveProperty('profileId');
    expect(((await call('model_default_profile_get', {})).data as { profileId: string | null; generation: number })).toMatchObject({ profileId: null, generation: 2 });
    expect(JSON.stringify(cleared)).not.toContain('operator-a');
  });
});
