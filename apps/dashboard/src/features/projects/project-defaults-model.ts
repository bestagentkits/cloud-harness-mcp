import { type BffEnvelope, bffPath } from '@/lib/bff-query';

/**
 * Project launch defaults and knowledge suggestions as the BFF projects them
 * (`project_defaults_*` and `project_knowledge_suggestion_*` in `apps/api/src/dashboard-response.ts`).
 * The runner schema (`ProjectDefaultsSchema` in `packages/contracts/src/project-defaults.ts`) is the
 * authority; the page only reads the fields it summarises and sends the owner's document back.
 */
export type ProjectRepositoryDefault = { url: string; alias: string; access?: 'read-write' | 'read-only'; ref?: string };

/** A task recipe the project offers to preset agents, pinned to the manifest digest of the owner's approval. */
export type ProjectRecipeDefault = { repository: string; name: string; manifestDigest: string };

export type ProjectDefaultsDocument = {
  repositoryUrl?: string;
  ref?: string;
  repositories?: ProjectRepositoryDefault[];
  primaryRepositoryAlias?: string;
  environmentId?: string;
  networkProfile?: string;
  skillSets?: Array<{ skillSetId: string; expectedGeneration: number }>;
  toolkits?: unknown[];
  preset?: string;
  profileId?: string;
  ship?: { verifyCommand?: string; baseBranch?: string };
  knowledge?: { inject?: boolean; maxBytes?: number; suggestAfterRuns?: boolean };
  recipes?: ProjectRecipeDefault[];
  [key: string]: unknown;
};

export type ProjectDefaultsRecord = {
  projectId: string;
  generation: number;
  defaults: ProjectDefaultsDocument | null;
  environmentConfirmedAt: number | null;
  updatedAt: number | null;
};

export type KnowledgeSuggestion = {
  suggestionId: string;
  projectId: string;
  workspaceId: string;
  agentId: string;
  generation: number;
  trigger: 'failure' | 'recovered';
  title: string;
  content: string;
  status: 'pending' | 'accepted' | 'dismissed';
  knowledgeItemId: string | null;
  createdAt: string;
  decidedAt: string | null;
};

export function projectDefaultsPath(projectId: string): string {
  return bffPath('projects', projectId, 'defaults');
}

export function knowledgeSuggestionsPath(projectId: string): string {
  return bffPath('projects', projectId, 'knowledge-suggestions');
}

export function knowledgeSuggestionReviewPath(suggestionId: string): string {
  return bffPath('knowledge-suggestions', suggestionId, 'review');
}

const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** The defaults record from a `/projects/:id/defaults` envelope; a malformed body reads as "no defaults, generation 0". */
export function defaultsFrom(body: unknown, projectId: string): ProjectDefaultsRecord {
  const data = (body as BffEnvelope<unknown> | undefined)?.data;
  if (!isObject(data)) return { projectId, generation: 0, defaults: null, environmentConfirmedAt: null, updatedAt: null };
  return {
    projectId,
    generation: typeof data.generation === 'number' ? data.generation : 0,
    defaults: isObject(data.defaults) ? data.defaults as ProjectDefaultsDocument : null,
    environmentConfirmedAt: typeof data.environmentConfirmedAt === 'number' ? data.environmentConfirmedAt : null,
    updatedAt: typeof data.updatedAt === 'number' ? data.updatedAt : null
  };
}

/** Suggestions from a `/projects/:id/knowledge-suggestions` envelope. */
export function suggestionsFrom(body: unknown): KnowledgeSuggestion[] {
  const data = (body as BffEnvelope<unknown> | undefined)?.data;
  const list = isObject(data) ? data.suggestions : undefined;
  return Array.isArray(list)
    ? list.filter((row): row is KnowledgeSuggestion => isObject(row) && typeof row.suggestionId === 'string' && typeof row.title === 'string')
    : [];
}

/** One line per repository default, in the order the owner wrote them. */
export function repositorySummary(defaults: ProjectDefaultsDocument | null): string[] {
  if (!defaults) return [];
  if (defaults.repositories?.length) {
    return defaults.repositories.map((entry) => `${entry.alias}: ${entry.url}${entry.ref ? ` @ ${entry.ref}` : ''}${entry.access === 'read-only' ? ' (read-only)' : ''}${entry.alias === defaults.primaryRepositoryAlias ? ' (primary)' : ''}`);
  }
  return defaults.repositoryUrl ? [`${defaults.repositoryUrl}${defaults.ref ? ` @ ${defaults.ref}` : ''}`] : [];
}

const isRecipe = (value: unknown): value is ProjectRecipeDefault => isObject(value)
  && typeof value.repository === 'string' && typeof value.name === 'string' && typeof value.manifestDigest === 'string';

/** The task recipes a defaults document lists; entries of an unexpected shape are left to the runner to refuse. */
export function projectRecipes(defaults: ProjectDefaultsDocument | null): ProjectRecipeDefault[] {
  return Array.isArray(defaults?.recipes) ? defaults.recipes.filter(isRecipe) : [];
}

/** One line per listed task recipe: `owner/repo: name`. */
export function recipeSummary(defaults: ProjectDefaultsDocument | null): string[] {
  return projectRecipes(defaults).map((recipe) => `${recipe.repository}: ${recipe.name}`);
}

const sameRecipe = (a: { repository: string; name: string }, b: { repository: string; name: string }) => a.repository === b.repository && a.name === b.name;

/**
 * The document with `recipe` listed (pinned to the digest given) or removed. Removing the last recipe
 * drops the field, so the saved document stays what an owner who never used recipes would write.
 */
export function withRecipe(defaults: ProjectDefaultsDocument | null, recipe: ProjectRecipeDefault, listed: boolean): ProjectDefaultsDocument {
  const others = projectRecipes(defaults).filter((entry) => !sameRecipe(entry, recipe));
  const next = listed ? [...others, recipe] : others;
  const rest: ProjectDefaultsDocument = { ...defaults };
  delete rest.recipes;
  return next.length ? { ...rest, recipes: next } : rest;
}

/**
 * Listed recipes the owner no longer approves at the listed digest: revoked, re-approved under
 * another manifest, or never approved. The runner refuses a save that still lists one.
 */
export function staleRecipes(defaults: ProjectDefaultsDocument | null, approved: ProjectRecipeDefault[]): ProjectRecipeDefault[] {
  return projectRecipes(defaults).filter((entry) => !approved.some((pin) => sameRecipe(pin, entry) && pin.manifestDigest === entry.manifestDigest));
}

export type DefaultsDraft = { ok: true; defaults: ProjectDefaultsDocument | null } | { ok: false; error: string };

/**
 * Reads the editor text: empty text clears the defaults, otherwise it must be one JSON object.
 * The runner validates every field and refuses what it does not accept, with the field named.
 */
export function parseDefaultsDraft(text: string): DefaultsDraft {
  if (!text.trim()) return { ok: true, defaults: null };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, error: 'Enter valid JSON, or leave the editor empty to clear the defaults.' };
  }
  if (!isObject(value)) return { ok: false, error: 'The defaults must be one JSON object.' };
  return { ok: true, defaults: value as ProjectDefaultsDocument };
}

/** The editor text for the saved defaults: indented JSON, or empty when none are set. */
export function draftText(defaults: ProjectDefaultsDocument | null): string {
  return defaults ? JSON.stringify(defaults, null, 2) : '';
}

/**
 * Whether saving `next` sets or changes the environment pin. Pinning makes every workspace opened
 * from the project receive that environment's secrets, so the runner requires an explicit
 * confirmation for it, and the page asks before sending one.
 */
export function pinNeedsConfirmation(current: ProjectDefaultsRecord, next: ProjectDefaultsDocument | null): boolean {
  const environmentId = next?.environmentId;
  if (typeof environmentId !== 'string' || !environmentId) return false;
  return current.defaults?.environmentId !== environmentId || current.environmentConfirmedAt === null;
}

/** The PUT body for the defaults, fenced on the generation the page read. */
export function defaultsBody(current: ProjectDefaultsRecord, defaults: ProjectDefaultsDocument | null, confirmed: boolean) {
  return {
    defaults,
    expectedGeneration: current.generation,
    ...(confirmed && pinNeedsConfirmation(current, defaults) ? { confirmEnvironmentInjection: true as const } : {})
  };
}

/** Starting point offered when a project has no defaults yet. */
export const DEFAULTS_TEMPLATE = JSON.stringify({
  repositories: [{ url: 'https://github.com/owner/repo', alias: 'app', access: 'read-write' }],
  networkProfile: 'dependency-access',
  preset: 'safe-coding',
  knowledge: { inject: true, maxBytes: 8192, suggestAfterRuns: true }
}, null, 2);
