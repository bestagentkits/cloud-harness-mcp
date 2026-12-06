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

  describe('task recipes', () => {
    const DIGEST = 'd'.repeat(64);
    const withRecipes = ProjectDefaultsSchema.parse({
      ...multi,
      recipes: [
        { repository: 'acme/api', name: 'test', manifestDigest: DIGEST },
        { repository: 'acme/api', name: 'lint', manifestDigest: DIGEST },
        { repository: 'acme/docs', name: 'build', manifestDigest: DIGEST }
      ]
    });

    it('admits every project recipe of the workspace repository when the call names none', () => {
      const resolved = resolveProjectAgentDefaults(withRecipes, {}, 'acme/api');
      expect(resolved.recipes?.map((recipe) => recipe.name)).toEqual(['test', 'lint']);
      expect(resolved.applied).toEqual(['preset', 'profileId', 'ship', 'recipes', 'knowledge']);
      // Another repository of the project offers only its own recipes.
      expect(resolveProjectAgentDefaults(withRecipes, {}, 'acme/docs').recipes).toEqual([withRecipes.recipes[2]]);
    });

    it('leaves the owner approvals alone for a repository the project lists no recipe for', () => {
      // Recipes listed for other repositories do not restrict this one, nor a non-GitHub checkout.
      for (const repository of ['acme/web', null]) {
        const resolved = resolveProjectAgentDefaults(withRecipes, {}, repository);
        expect(resolved).not.toHaveProperty('recipes');
        expect(resolved.applied).not.toContain('recipes');
      }
      // A call that names recipes there still widens the project list.
      expect(() => resolveProjectAgentDefaults(withRecipes, { recipes: ['test'] }, 'acme/web')).toThrow(ProjectWideningError);
      expect(resolveProjectAgentDefaults(withRecipes, { recipes: [] }, 'acme/web').recipes).toEqual([]);
    });

    it('lets a call narrow the project recipes, down to none', () => {
      const narrowed = resolveProjectAgentDefaults(withRecipes, { recipes: ['lint'] }, 'acme/api');
      expect(narrowed.recipes).toEqual([withRecipes.recipes[1]]);
      expect(narrowed.narrowed).toEqual(['recipes']);
      const none = resolveProjectAgentDefaults(withRecipes, { recipes: [] }, 'acme/api');
      expect(none.recipes).toEqual([]);
      expect(none.narrowed).toEqual(['recipes']);
    });

    it('refuses a recipe the project does not list for the workspace repository', () => {
      expect(() => resolveProjectAgentDefaults(withRecipes, { recipes: ['typecheck'] }, 'acme/api')).toThrow(ProjectWideningError);
      expect(() => resolveProjectAgentDefaults(withRecipes, { recipes: ['build'] }, 'acme/api')).toThrow(/does not list the build recipe/u);
      // A project without recipes offers none, so any named recipe widens.
      expect(() => resolveProjectAgentDefaults(defaults, { recipes: ['test'] }, 'acme/api')).toThrow(ProjectWideningError);
    });

    it('refuses recipes without a preset, and leaves a project without recipes unrestricted', () => {
      const presetless = ProjectDefaultsSchema.parse({ repositoryUrl: 'https://github.com/acme/api' });
      expect(() => resolveProjectAgentDefaults(presetless, { recipes: ['test'] }, 'acme/api')).toThrow(ProjectLaunchInputError);
      expect(resolveProjectAgentDefaults(defaults, {}, 'acme/api')).not.toHaveProperty('recipes');
      expect(resolveProjectAgentDefaults(null, { preset: 'research' }, 'acme/api')).not.toHaveProperty('recipes');
    });
  });
});

describe('ProjectDefaultsSchema', () => {
  it('rejects a ship recipe without a shipping preset and both repository shapes at once', () => {
    expect(ProjectDefaultsSchema.safeParse({ ship: { verifyCommand: 'npm test', baseBranch: 'dev' } }).success).toBe(false);
    expect(ProjectDefaultsSchema.safeParse({ repositoryUrl: 'https://github.com/a/b', repositories: [{ url: 'https://github.com/a/c', alias: 'c' }] }).success).toBe(false);
    expect(ProjectDefaultsSchema.safeParse({ knowledge: { maxBytes: 1_000_000 } }).success).toBe(false);
  });

  it('defaults recipes to none and rejects duplicate recipes or a repository the project does not open', () => {
    const recipe = { repository: 'acme/api', name: 'test', manifestDigest: 'd'.repeat(64) };
    expect(ProjectDefaultsSchema.parse({}).recipes).toEqual([]);
    expect(ProjectDefaultsSchema.safeParse({ repositoryUrl: 'https://github.com/acme/api', recipes: [recipe] }).success).toBe(true);
    expect(ProjectDefaultsSchema.safeParse({ recipes: [recipe, recipe] }).success).toBe(false);
    expect(ProjectDefaultsSchema.safeParse({ repositoryUrl: 'https://github.com/acme/other', recipes: [recipe] }).success).toBe(false);
    expect(ProjectDefaultsSchema.safeParse({ recipes: [{ ...recipe, name: 'deploy' }] }).success).toBe(false);
    expect(ProjectDefaultsSchema.safeParse({ recipes: [{ ...recipe, manifestDigest: 'short' }] }).success).toBe(false);
  });

  it('takes agent_spawn recipes as unique task recipe names only', () => {
    const spawn = (recipes: unknown) => TOOL_SCHEMA_BY_NAME.agent_spawn.safeParse({ projectId, prompt: 'Fix it.', proxyOperations: ['files_read'], idempotencyKey: 'spawn-key-1', recipes }).success;
    expect(spawn(['test', 'lint'])).toBe(true);
    expect(spawn([])).toBe(true);
    expect(spawn(['test', 'test'])).toBe(false);
    expect(spawn(['deploy'])).toBe(false);
    expect(spawn([{ name: 'test', manifestDigest: 'd'.repeat(64) }])).toBe(false);
  });
});
