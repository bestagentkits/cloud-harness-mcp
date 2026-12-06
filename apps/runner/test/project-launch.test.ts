import { describe, expect, it } from 'vitest';
import { ProjectDefaultsSchema, TOOL_SCHEMA_BY_NAME, type ProjectDefaultsInput } from '@cloud-harness/contracts';
import { ProjectLaunchInputError, ProjectWideningError, resolveProjectAgentDefaults, resolveProjectWorkspaceOpen, type ProjectWorkspaceOpenInput } from '../src/project-launch.js';
import type { ProjectDefaultsRecord } from '../src/project-defaults-store.js';

const projectId = `prj_${'a'.repeat(24)}`;
const environmentId = `env_${'e'.repeat(24)}`;
const otherEnvironmentId = `env_${'f'.repeat(24)}`;
const skillSetId = `skset_${'s'.repeat(24)}`;

function record(defaults: ProjectDefaultsInput | null, environmentConfirmedAt: number | null = 1): ProjectDefaultsRecord {
  return { projectId, generation: 3, defaults: defaults === null ? null : ProjectDefaultsSchema.parse(defaults), environmentConfirmedAt, updatedAt: 1 };
}

function callerInput(input: Record<string, unknown>): ProjectWorkspaceOpenInput {
  return TOOL_SCHEMA_BY_NAME.workspace_open.parse({ projectId, ...input }) as ProjectWorkspaceOpenInput;
}

const environmentOf = (id: string): string | null => (id === environmentId ? projectId : id === otherEnvironmentId ? `prj_${'z'.repeat(24)}` : null);

const multi: ProjectDefaultsInput = {
  repositories: [
    { url: 'https://github.com/acme/api', alias: 'api', access: 'read-write' },
    { url: 'https://github.com/acme/docs', alias: 'docs', access: 'read-only', ref: 'main' }
  ],
  primaryRepositoryAlias: 'api',
  environmentId,
  networkProfile: 'dependency-access',
  skillSets: [{ skillSetId, expectedGeneration: 2 }],
  preset: 'ship-pr',
  profileId: 'fast',
  ship: { verifyCommand: 'npm test', baseBranch: 'dev' }
};

describe('resolveProjectWorkspaceOpen', () => {
  it('expands every default in one call and reports what it applied', () => {
    const { request, summary } = resolveProjectWorkspaceOpen(record(multi), callerInput({}), environmentOf);
    expect(request).toMatchObject({
      repositories: multi.repositories,
      primaryRepositoryAlias: 'api',
      environmentId,
      confirmEnvironmentInjection: true,
      networkProfile: 'dependency-access',
      skillSets: [{ skillSetId, expectedGeneration: 2 }]
    });
    expect(request).not.toHaveProperty('projectId');
    expect(() => TOOL_SCHEMA_BY_NAME.workspace_open.parse(request)).not.toThrow();
    expect(summary).toEqual({ projectId, generation: 3, applied: ['repositories', 'environment', 'networkProfile', 'skillSets'], narrowed: [] });
  });

  it('accepts narrowing overrides: a repository subset, read-only access, network-none and no environment', () => {
    const { request, summary } = resolveProjectWorkspaceOpen(record(multi), callerInput({
      repositories: [{ url: 'https://github.com/acme/api', alias: 'api', access: 'read-only' }],
      networkProfile: 'network-none',
      omitProjectEnvironment: true
    }), environmentOf);
    expect(request.repositories).toEqual([{ url: 'https://github.com/acme/api', alias: 'api', access: 'read-only' }]);
    expect(request.networkProfile).toBe('network-none');
    expect(request).not.toHaveProperty('environmentId');
    expect(summary.narrowed).toEqual(expect.arrayContaining(['repositories', 'environment', 'networkProfile']));
  });

  it('keeps a project read-only repository read-only even when the caller asks for read-write', () => {
    const { request } = resolveProjectWorkspaceOpen(record(multi), callerInput({
      repositories: [{ url: 'https://github.com/acme/docs', alias: 'docs', access: 'read-write' }]
    }), environmentOf);
    expect(request.repositories).toEqual([{ url: 'https://github.com/acme/docs', alias: 'docs', access: 'read-only', ref: 'main' }]);
  });

  it.each([
    ['a repository outside the project', { repositories: [{ url: 'https://github.com/evil/other', alias: 'other' }] }, 'repositories'],
    ['a different environment', { environmentId: otherEnvironmentId, confirmEnvironmentInjection: true }, 'environment'],
    ['skill sets the project does not pin', { skillSets: [{ skillSetId: `skset_${'t'.repeat(24)}`, expectedGeneration: 1 }] }, 'skillSets'],
    ['a different skill set generation', { skillSets: [{ skillSetId, expectedGeneration: 3 }] }, 'skillSets'],
    ['skill overrides over pinned sets', { skillOverrides: { review: `skrev_${'r'.repeat(24)}` } }, 'skillSets']
  ])('refuses %s as widening', (_label, override, field) => {
    expect(() => resolveProjectWorkspaceOpen(record(multi), callerInput(override), environmentOf))
      .toThrow(expect.objectContaining({ name: 'ProjectWideningError', field }) as Error);
  });

  it('refuses dependency-access when the project pins network-none', () => {
    expect(() => resolveProjectWorkspaceOpen(record({ repositoryUrl: 'https://github.com/acme/api', networkProfile: 'network-none' }),
      callerInput({ networkProfile: 'dependency-access' }), environmentOf)).toThrow(ProjectWideningError);
  });

  it('refuses a single-repository open of a read-only project repository, which would drop read-only', () => {
    expect(() => resolveProjectWorkspaceOpen(record(multi), callerInput({ repositoryUrl: 'https://github.com/acme/docs' }), environmentOf))
      .toThrow(ProjectWideningError);
  });

  it('refuses another repository for a single-repository project and keeps the project ref otherwise', () => {
    const single = record({ repositoryUrl: 'https://github.com/acme/api', ref: 'dev' });
    expect(() => resolveProjectWorkspaceOpen(single, callerInput({ repositoryUrl: 'https://github.com/acme/other' }), environmentOf)).toThrow(ProjectWideningError);
    expect(resolveProjectWorkspaceOpen(single, callerInput({}), environmentOf).request).toMatchObject({ repositoryUrl: 'https://github.com/acme/api', ref: 'dev' });
    expect(resolveProjectWorkspaceOpen(single, callerInput({ repositoryUrl: 'https://github.com/acme/api.git', ref: 'feature' }), environmentOf).request)
      .toMatchObject({ repositoryUrl: 'https://github.com/acme/api.git', ref: 'feature' });
  });

  it('lets the caller name only an environment of the same project when the project pins none', () => {
    const open = record({ repositoryUrl: 'https://github.com/acme/api' });
    expect(resolveProjectWorkspaceOpen(open, callerInput({ environmentId, confirmEnvironmentInjection: true }), environmentOf).request)
      .toMatchObject({ environmentId, confirmEnvironmentInjection: true });
    expect(() => resolveProjectWorkspaceOpen(open, callerInput({ environmentId: otherEnvironmentId, confirmEnvironmentInjection: true }), environmentOf))
      .toThrow(ProjectWideningError);
  });

  it('fails closed on a pinned environment that is gone or lacks the owner confirmation', () => {
    expect(() => resolveProjectWorkspaceOpen(record(multi), callerInput({}), () => null)).toThrow(ProjectLaunchInputError);
    expect(() => resolveProjectWorkspaceOpen(record(multi, null), callerInput({}), environmentOf)).toThrow(ProjectLaunchInputError);
  });

  it('needs repositories from the project or the call', () => {
    expect(() => resolveProjectWorkspaceOpen(record(null), callerInput({}), environmentOf)).toThrow(ProjectLaunchInputError);
    expect(resolveProjectWorkspaceOpen(record(null), callerInput({ repositoryUrl: 'https://github.com/acme/api' }), environmentOf).request)
      .toMatchObject({ repositoryUrl: 'https://github.com/acme/api' });
  });
});

describe('resolveProjectAgentDefaults', () => {
  const defaults = ProjectDefaultsSchema.parse(multi);

  it('fills the preset, model profile and ship recipe the call omits', () => {
    expect(resolveProjectAgentDefaults(defaults, {})).toEqual({
      preset: 'ship-pr', profileId: 'fast', ship: multi.ship, applied: ['preset', 'profileId', 'ship', 'knowledge'], narrowed: []
    });
  });

  it('accepts a narrower preset and drops the ship recipe it cannot run', () => {
    const resolved = resolveProjectAgentDefaults(defaults, { preset: 'safe-coding' });
    expect(resolved.preset).toBe('safe-coding');
    expect(resolved).not.toHaveProperty('ship');
    expect(resolved.narrowed).toEqual(['preset']);
  });

  it('refuses a preset above the project preset', () => {
    expect(() => resolveProjectAgentDefaults(defaults, { preset: 'full-autonomy' })).toThrow(ProjectWideningError);
  });

  it('refuses a caller ship recipe when the project preset cannot ship', () => {
    const research = ProjectDefaultsSchema.parse({ preset: 'research' });
    expect(() => resolveProjectAgentDefaults(research, { ship: { verifyCommand: 'npm test', baseBranch: 'dev' } })).toThrow(ProjectWideningError);
  });

  it('does not impose the project profile on a continuation', () => {
    expect(resolveProjectAgentDefaults(defaults, { continueFrom: `agent_${'c'.repeat(24)}` })).not.toHaveProperty('profileId');
  });
});

describe('ProjectDefaultsSchema', () => {
  it('rejects a ship recipe without a shipping preset and both repository shapes at once', () => {
    expect(ProjectDefaultsSchema.safeParse({ ship: { verifyCommand: 'npm test', baseBranch: 'dev' } }).success).toBe(false);
    expect(ProjectDefaultsSchema.safeParse({ repositoryUrl: 'https://github.com/a/b', repositories: [{ url: 'https://github.com/a/c', alias: 'c' }] }).success).toBe(false);
    expect(ProjectDefaultsSchema.safeParse({ knowledge: { maxBytes: 1_000_000 } }).success).toBe(false);
  });
});
