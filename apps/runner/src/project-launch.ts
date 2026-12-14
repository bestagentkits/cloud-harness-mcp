import {
  normalizedRepositoryUrlKey,
  presetWithin,
  toolkitSelectionIdentity,
  type CapabilityPreset,
  type ProjectDefaults,
  type ProjectLaunchField,
  type ProjectLaunchSummary,
  type ProjectRecipe,
  type TaskRecipeName,
  type ToolkitSelection
} from '@cloud-harness/contracts';
import type { ProjectDefaultsRecord } from './project-defaults-store.js';

/** A launch field that would widen what the owner set on the Project. Mapped to FORBIDDEN. */
export class ProjectWideningError extends Error {
  constructor(readonly field: ProjectLaunchField, message: string) {
    super(message);
    this.name = 'ProjectWideningError';
  }
}

/** A Project that cannot serve the launch as asked (no repositories, a dangling environment). Mapped to INVALID_INPUT. */
export class ProjectLaunchInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProjectLaunchInputError';
  }
}

type RepositoryEntry = { url: string; alias: string; ref?: string | undefined; access: 'read-write' | 'read-only' };

/** The validated `workspace_open` input fields the resolver reads. */
export type ProjectWorkspaceOpenInput = Record<string, unknown> & {
  projectId?: string | undefined;
  omitProjectEnvironment?: true | undefined;
  repositoryUrl?: string | undefined;
  ref?: string | undefined;
  repositories?: RepositoryEntry[] | undefined;
  primaryRepositoryAlias?: string | undefined;
  environmentId?: string | undefined;
  confirmEnvironmentInjection?: true | undefined;
  networkProfile?: 'network-none' | 'dependency-access' | undefined;
  skillSets: Array<{ skillSetId: string; expectedGeneration: number }>;
  toolkits: ToolkitSelection[];
  kitLocks?: unknown[] | undefined;
  skillOverrides: Record<string, unknown>;
  allowToolkitWorkspaceChanges?: true | undefined;
};

export type ProjectWorkspaceOpenResolution = {
  /** The expanded `workspace_open` request without the project fields; re-validate it before use. */
  request: Record<string, unknown>;
  summary: ProjectLaunchSummary;
};

const sameKey = (left: string, right: string): boolean => normalizedRepositoryUrlKey(left) === normalizedRepositoryUrlKey(right);
const narrowerAccess = (left: RepositoryEntry['access'], right: RepositoryEntry['access']): RepositoryEntry['access'] =>
  left === 'read-only' || right === 'read-only' ? 'read-only' : 'read-write';
const stableJson = (value: unknown): string => JSON.stringify(value, (_key, inner: unknown) => (
  inner && typeof inner === 'object' && !Array.isArray(inner)
    ? Object.fromEntries(Object.entries(inner as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)))
    : inner
));

function resolveRepositories(defaults: ProjectDefaults | null, input: ProjectWorkspaceOpenInput, applied: Set<ProjectLaunchField>, narrowed: Set<ProjectLaunchField>): Record<string, unknown> {
  const callerRepositories = input.repositories;
  const callerUrl = input.repositoryUrl;
  if (defaults?.repositoryUrl !== undefined) {
    if (callerRepositories !== undefined) throw new ProjectWideningError('repositories', 'the project pins a single repository; pass repositoryUrl or omit it');
    if (callerUrl !== undefined && !sameKey(callerUrl, defaults.repositoryUrl)) throw new ProjectWideningError('repositories', 'repositoryUrl is not a repository of this project');
    if (callerUrl === undefined) applied.add('repositories');
    const ref = input.ref ?? defaults.ref;
    return { repositoryUrl: callerUrl ?? defaults.repositoryUrl, ...(ref === undefined ? {} : { ref }) };
  }
  if (defaults?.repositories !== undefined) {
    const pinned = defaults.repositories as RepositoryEntry[];
    const find = (url: string): RepositoryEntry | undefined => pinned.find((entry) => sameKey(entry.url, url));
    if (callerUrl !== undefined) {
      const entry = find(callerUrl);
      if (!entry) throw new ProjectWideningError('repositories', 'repositoryUrl is not a repository of this project');
      // A single-repository workspace has no per-repository access, so it would drop read-only.
      if (entry.access === 'read-only') throw new ProjectWideningError('repositories', 'the project grants this repository read-only; open it through repositories to keep read-only access');
      narrowed.add('repositories');
      const ref = input.ref ?? entry.ref;
      return { repositoryUrl: callerUrl, ...(ref === undefined ? {} : { ref }) };
    }
    if (callerRepositories !== undefined) {
      let narrowedAny = callerRepositories.length < pinned.length;
      const repositories = callerRepositories.map((entry) => {
        const project = find(entry.url);
        if (!project) throw new ProjectWideningError('repositories', `repository ${entry.alias} is not a repository of this project`);
        const access = narrowerAccess(entry.access, project.access);
        if (access !== project.access) narrowedAny = true;
        const ref = entry.ref ?? project.ref;
        return { url: entry.url, alias: entry.alias, access, ...(ref === undefined ? {} : { ref }) };
      });
      if (narrowedAny) narrowed.add('repositories');
      return { repositories, ...(input.primaryRepositoryAlias === undefined ? {} : { primaryRepositoryAlias: input.primaryRepositoryAlias }) };
    }
    applied.add('repositories');
    const primary = input.primaryRepositoryAlias ?? defaults.primaryRepositoryAlias;
    return { repositories: pinned, ...(primary === undefined ? {} : { primaryRepositoryAlias: primary }) };
  }
  if (callerUrl === undefined && callerRepositories === undefined) {
    throw new ProjectLaunchInputError('the project sets no default repositories; set them on the Dashboard project page or pass repositoryUrl');
  }
  return callerRepositories !== undefined
    ? { repositories: callerRepositories, ...(input.primaryRepositoryAlias === undefined ? {} : { primaryRepositoryAlias: input.primaryRepositoryAlias }) }
    : { repositoryUrl: callerUrl, ...(input.ref === undefined ? {} : { ref: input.ref }) };
}

/** Fields the project resolution owns; every other caller field passes through unchanged. */
const RESOLVED_OPEN_FIELDS: ReadonlySet<string> = new Set([
  'projectId', 'omitProjectEnvironment', 'repositoryUrl', 'ref', 'repositories', 'primaryRepositoryAlias',
  'environmentId', 'confirmEnvironmentInjection', 'networkProfile', 'skillSets', 'toolkits', 'allowToolkitWorkspaceChanges'
]);

/**
 * Expands `workspace_open({projectId, ...})` into an ordinary `workspace_open` request from the
 * Project defaults. A field the caller passes may only narrow a default; any widening throws
 * {@link ProjectWideningError}. `environmentProject` answers the active project of an environment
 * (null when it is not the principal's or not active), so an environment the caller names must
 * belong to the same project.
 */
export function resolveProjectWorkspaceOpen(
  record: ProjectDefaultsRecord,
  input: ProjectWorkspaceOpenInput,
  environmentProject: (environmentId: string) => string | null
): ProjectWorkspaceOpenResolution {
  const defaults = record.defaults;
  const applied = new Set<ProjectLaunchField>();
  const narrowed = new Set<ProjectLaunchField>();
  const omitProjectEnvironment = input.omitProjectEnvironment;
  const rest = Object.fromEntries(Object.entries(input).filter(([key]) => !RESOLVED_OPEN_FIELDS.has(key)));
  const request: Record<string, unknown> = { ...rest, ...resolveRepositories(defaults, input, applied, narrowed) };

  const pinnedEnvironment = defaults?.environmentId;
  if (pinnedEnvironment !== undefined) {
    if (record.environmentConfirmedAt === null) throw new ProjectLaunchInputError('the project environment pin lacks the owner confirmation; re-save it on the Dashboard');
    if (input.environmentId !== undefined && input.environmentId !== pinnedEnvironment) {
      throw new ProjectWideningError('environment', 'environmentId differs from the environment the project pins');
    }
    if (omitProjectEnvironment) {
      narrowed.add('environment');
    } else {
      if (environmentProject(pinnedEnvironment) !== record.projectId) throw new ProjectLaunchInputError('the environment the project pins is no longer an active environment of this project');
      request.environmentId = pinnedEnvironment;
      request.confirmEnvironmentInjection = true;
      if (input.environmentId === undefined) applied.add('environment');
    }
  } else if (input.environmentId !== undefined) {
    if (environmentProject(input.environmentId) !== record.projectId) throw new ProjectWideningError('environment', 'environmentId is not an active environment of this project');
    request.environmentId = input.environmentId;
    request.confirmEnvironmentInjection = input.confirmEnvironmentInjection;
  }

  const pinnedNetwork = defaults?.networkProfile;
  if (pinnedNetwork === 'network-none' && input.networkProfile === 'dependency-access') {
    throw new ProjectWideningError('networkProfile', 'the project pins network-none; dependency-access would widen it');
  }
  const network = input.networkProfile ?? pinnedNetwork;
  if (network !== undefined) request.networkProfile = network;
  if (input.networkProfile === undefined && pinnedNetwork !== undefined) applied.add('networkProfile');
  if (pinnedNetwork === 'dependency-access' && input.networkProfile === 'network-none') narrowed.add('networkProfile');

  const pinnedSets = defaults?.skillSets ?? [];
  if (pinnedSets.length > 0 && input.skillSets.length > 0) {
    for (const set of input.skillSets) {
      if (!pinnedSets.some((pinned) => pinned.skillSetId === set.skillSetId && pinned.expectedGeneration === set.expectedGeneration)) {
        throw new ProjectWideningError('skillSets', `skill set ${set.skillSetId} at generation ${set.expectedGeneration} is not pinned by this project`);
      }
    }
    if (input.skillSets.length < pinnedSets.length) narrowed.add('skillSets');
  }
  request.skillSets = input.skillSets.length > 0 ? input.skillSets : pinnedSets;
  if (input.skillSets.length === 0 && pinnedSets.length > 0) applied.add('skillSets');

  const pinnedToolkits = defaults?.toolkits ?? [];
  if (pinnedToolkits.length > 0 && input.toolkits.length > 0) {
    for (const toolkit of input.toolkits) {
      const pinned = pinnedToolkits.find((candidate) => toolkitSelectionIdentity(candidate) === toolkitSelectionIdentity(toolkit));
      if (!pinned || stableJson(pinned) !== stableJson(toolkit)) {
        throw new ProjectWideningError('toolkits', `toolkit ${toolkitSelectionIdentity(toolkit)} is not pinned by this project`);
      }
    }
    if (input.toolkits.length < pinnedToolkits.length) narrowed.add('toolkits');
  }
  const toolkits = input.toolkits.length > 0 ? input.toolkits : pinnedToolkits;
  request.toolkits = toolkits;
  if (input.toolkits.length === 0 && pinnedToolkits.length > 0) applied.add('toolkits');
  if (toolkits.some((toolkit) => toolkit.scope === 'workspace') && (input.allowToolkitWorkspaceChanges || defaults?.allowToolkitWorkspaceChanges)) {
    request.allowToolkitWorkspaceChanges = true;
  }

  const pinsSkillContent = pinnedSets.length > 0 || pinnedToolkits.length > 0;
  if (pinsSkillContent && input.kitLocks !== undefined) throw new ProjectWideningError('toolkits', 'the project pins its skill sets and toolkits; kitLocks would add skills');
  if (pinsSkillContent && Object.keys(input.skillOverrides).length > 0) throw new ProjectWideningError('skillSets', 'the project pins its skill sets and toolkits; skillOverrides would change their content');

  return {
    request,
    summary: { projectId: record.projectId, generation: record.generation, applied: [...applied], narrowed: [...narrowed] }
  };
}

export type ProjectAgentDefaults = {
  preset?: CapabilityPreset;
  profileId?: string;
  ship?: ProjectDefaults['ship'];
  /**
   * The project recipes the launch admits for the workspace repository, each with the digest the
   * project pins. Undefined when the project lists none and the call names none: recipe approval
   * alone then decides, as for any preset agent. An empty list admits no recipe.
   */
  recipes?: ProjectRecipe[];
  applied: ProjectLaunchField[];
  narrowed: ProjectLaunchField[];
};

/**
 * The project recipes a launch admits. They apply only to a preset agent, because only its commands
 * pass the gate that honours them, so a call that names recipes without a preset is refused rather
 * than silently ignored. A recipe the project does not list for the workspace repository is a
 * widening. The owner's approval of each admitted digest is re-checked at admission and at every
 * run, never here.
 */
function resolveProjectRecipes(
  defaults: ProjectDefaults | null,
  repository: string | null,
  requested: TaskRecipeName[] | undefined,
  preset: CapabilityPreset | undefined,
  applied: ProjectLaunchField[],
  narrowed: ProjectLaunchField[]
): ProjectRecipe[] | undefined {
  const listed = defaults?.recipes ?? [];
  if (requested !== undefined && preset === undefined) throw new ProjectLaunchInputError('recipes apply to a preset agent; pass a preset or omit recipes');
  if (preset === undefined) return undefined;
  const offered = repository === null ? [] : listed.filter((recipe) => recipe.repository === repository);
  // A project that lists no recipe for this repository leaves the owner's approvals for it alone,
  // unless the call itself names recipes (which must then be listed).
  if (requested === undefined) {
    if (offered.length === 0) return undefined;
    applied.push('recipes');
    return offered;
  }
  for (const name of requested) {
    if (!offered.some((recipe) => recipe.name === name)) {
      throw new ProjectWideningError('recipes', `the project does not list the ${name} recipe for ${repository ?? 'this workspace repository'}`);
    }
  }
  if (requested.length < offered.length) narrowed.push('recipes');
  return offered.filter((recipe) => requested.includes(recipe.name));
}

/**
 * The agent launch fields a project-bound `agent_spawn` takes from the Project. A caller preset
 * must be at or below the project preset (it is still admitted against the owner policy
 * afterwards); a caller ship recipe needs a project preset that admits shipping. The project ship
 * recipe applies only while the resolved preset admits shipping. `repository` is the recipe key
 * of the workspace checkout (null when it is not one GitHub repository), which selects the
 * project recipes the launch may admit.
 */
export function resolveProjectAgentDefaults(
  defaults: ProjectDefaults | null,
  input: { preset?: CapabilityPreset; profileId?: string; ship?: ProjectDefaults['ship']; continueFrom?: string; recipes?: TaskRecipeName[] },
  repository: string | null = null
): ProjectAgentDefaults {
  const applied: ProjectLaunchField[] = [];
  const narrowed: ProjectLaunchField[] = [];
  const pinnedPreset = defaults?.preset;
  if (input.preset !== undefined && pinnedPreset !== undefined && !presetWithin(input.preset, pinnedPreset)) {
    throw new ProjectWideningError('preset', `preset ${input.preset} is above the project preset ${pinnedPreset}`);
  }
  const preset = input.preset ?? pinnedPreset;
  if (input.preset === undefined && pinnedPreset !== undefined) applied.push('preset');
  if (input.preset !== undefined && pinnedPreset !== undefined && input.preset !== pinnedPreset) narrowed.push('preset');
  // A continuation keeps its predecessor's profile, so the project profile is not imposed on it.
  const profileId = input.profileId ?? (input.continueFrom === undefined ? defaults?.profileId : undefined);
  if (input.profileId === undefined && profileId !== undefined) applied.push('profileId');
  let ship = input.ship;
  if (ship === undefined && defaults?.ship !== undefined && preset !== undefined && presetWithin('ship-pr', preset)) {
    ship = defaults.ship;
    applied.push('ship');
  }
  if (input.ship !== undefined && pinnedPreset !== undefined && !presetWithin('ship-pr', pinnedPreset)) {
    throw new ProjectWideningError('ship', 'the project preset does not admit shipping');
  }
  const recipes = resolveProjectRecipes(defaults, repository, input.recipes, preset, applied, narrowed);
  if (defaults?.knowledge.inject) applied.push('knowledge');
  return {
    ...(preset === undefined ? {} : { preset }),
    ...(profileId === undefined ? {} : { profileId }),
    ...(ship === undefined ? {} : { ship }),
    ...(recipes === undefined ? {} : { recipes }),
    applied,
    narrowed
  };
}
