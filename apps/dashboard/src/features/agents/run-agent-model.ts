/**
 * The rules behind the "Run Pi agent" form. Everything here only narrows what the operator may
 * ask for; the runner re-checks every rule (network posture, ACTIVE profile, operations and budget
 * within the profile ceiling and the execution policy) and its refusal is the one that counts.
 */
import type { ModelProfile, PriceLevel } from '@/features/models/models-types';
import type { Workspace } from '@/features/workspaces/workspace-model';
import { formatCostMicros, formatNumber } from '@/lib/format';
import { utf8Bytes } from './agent-model';
import { DEFAULT_ENGINE, type EngineKind } from './launch-engine-model';

/**
 * Mirrors `AgentProxyOperationSchema` in `packages/contracts/src/runner-api.ts`, without the
 * brokered-only operations (`BROKERED_ONLY_PROXY_OPERATIONS`: exec_run, git_status, git_diff),
 * which the runner grants only to a coding-workflow agent and refuses for a direct spawn.
 */
export const SPAWNABLE_OPERATIONS = [
  'files_list', 'files_read', 'grep_search', 'symbols_search', 'symbols_references',
  'files_write', 'files_apply_patch', 'files_mkdir', 'files_move', 'files_delete'
] as const;
export type SpawnableOperation = (typeof SPAWNABLE_OPERATIONS)[number];

export const OPERATION_LABELS: Record<SpawnableOperation, string> = {
  files_list: 'List files',
  files_read: 'Read files',
  grep_search: 'Search file contents',
  symbols_search: 'Find symbols',
  symbols_references: 'Find symbol references',
  files_write: 'Write files',
  files_apply_patch: 'Apply patches',
  files_mkdir: 'Create directories',
  files_move: 'Move or rename files',
  files_delete: 'Delete files'
};

const WRITE_OPERATIONS = new Set<SpawnableOperation>(['files_write', 'files_apply_patch', 'files_mkdir', 'files_move', 'files_delete']);
export const isWriteOperation = (operation: SpawnableOperation) => WRITE_OPERATIONS.has(operation);

export type PermissionPreset = 'read-only' | 'edit' | 'custom';
export const PRESET_OPERATIONS: Record<Exclude<PermissionPreset, 'custom'>, readonly SpawnableOperation[]> = {
  'read-only': ['files_list', 'files_read', 'grep_search', 'symbols_search', 'symbols_references'],
  edit: ['files_list', 'files_read', 'grep_search', 'symbols_search', 'symbols_references', 'files_write', 'files_apply_patch', 'files_mkdir']
};
export const PRESET_LABELS: Record<PermissionPreset, string> = {
  'read-only': 'Read-only: list, read and search',
  edit: 'Edit: read-only plus write, patch and create directories',
  custom: 'Custom: choose each operation'
};

/** Bounds of `agent_spawn` in `packages/contracts/src/tool-schemas.ts`. */
export const SPAWN_BOUNDS = {
  promptBytes: 131_072,
  ttlSeconds: { min: 30, max: 86_400, default: 900 },
  maxInputTokens: { min: 1, max: 2_000_000, default: 200_000 },
  maxOutputTokens: { min: 1, max: 2_000_000, default: 32_000 },
  maxCostMicros: { min: 0, max: 1_000_000_000, default: 10_000_000 }
} as const;

/** The runner admits an agent only into an ACTIVE workspace opened with `network-none`. */
export type WorkspaceEligibility = { eligible: true } | { eligible: false; reason: string };

export function workspaceEligibility(workspace: Workspace): WorkspaceEligibility {
  if (workspace.status !== 'ACTIVE') return { eligible: false, reason: 'not active' };
  if (workspace.networkProfile === 'network-none') return { eligible: true };
  if (workspace.networkProfile === undefined) return { eligible: false, reason: 'network posture not reported' };
  return { eligible: false, reason: 'network enabled; agents need No network' };
}

export type ProfileState = { selectable: boolean; label: string; warning?: string };

/** ACTIVE profiles run; any other state is shown but cannot be chosen. A missing or stale check warns. */
export function profileState(profile: ModelProfile): ProfileState {
  if (profile.status !== 'ACTIVE' || !profile.activeRevision) {
    const label = profile.status === 'DISABLED' ? 'disabled' : profile.status === 'SYNC_FAILED' ? 'sync failed' : profile.status === 'SYNC_PENDING' ? 'sync pending' : 'not active';
    return { selectable: false, label };
  }
  const check = profile.lastVerification;
  if (!check || check.outcome === 'not_tested') return { selectable: true, label: 'unverified', warning: 'This profile was never checked against its provider. A spawn may fail at the first model call.' };
  if (check.revisionId !== profile.activeRevisionId) return { selectable: true, label: 'unverified revision', warning: 'The last provider check was for an earlier revision of this profile.' };
  if (check.outcome === 'failed') return { selectable: true, label: 'check failed', warning: 'The last provider check failed. A spawn will likely fail at the first model call.' };
  if (check.outcome === 'limited') return { selectable: true, label: 'limited', warning: 'The last provider check passed with limitations.' };
  return { selectable: true, label: 'verified' };
}

/** The operations a preset asks for that this profile's ceiling allows, and the ones it drops. */
export function presetOperations(preset: Exclude<PermissionPreset, 'custom'>, ceiling: readonly string[]): { granted: SpawnableOperation[]; dropped: SpawnableOperation[] } {
  const allowed = new Set(ceiling);
  const wanted = PRESET_OPERATIONS[preset];
  return { granted: wanted.filter((operation) => allowed.has(operation)), dropped: wanted.filter((operation) => !allowed.has(operation)) };
}

export type RunAgentDraft = {
  workspaceId: string;
  profileId: string;
  prompt: string;
  operations: SpawnableOperation[];
  ttlMinutes: string;
  maxInputTokens: string;
  maxOutputTokens: string;
  maxCostUsd: string;
  /** The engine; the default engine is never named in the body. */
  runtime: EngineKind;
  /** A runtime account connection id, or '' for none (API key through the Model Gateway). */
  accountConnectionId: string;
};

export type RunAgentBody = {
  prompt: string;
  profileId: string;
  proxyOperations: SpawnableOperation[];
  idempotencyKey: string;
  ttlSeconds: number;
  maxInputTokens: number;
  maxOutputTokens: number;
  maxCostMicros: number;
  runtime?: EngineKind;
  accountConnectionId?: string;
};

/** Default caps: the contract default, lowered to the profile's own limit. */
export function defaultCaps(profile: ModelProfile | undefined): Pick<RunAgentDraft, 'ttlMinutes' | 'maxInputTokens' | 'maxOutputTokens' | 'maxCostUsd'> {
  const limits = profile?.activeRevision?.limits;
  const input = Math.min(SPAWN_BOUNDS.maxInputTokens.default, limits?.maxInputTokens ?? Infinity);
  const output = Math.min(SPAWN_BOUNDS.maxOutputTokens.default, limits?.maxOutputTokens ?? Infinity);
  const cost = Math.min(SPAWN_BOUNDS.maxCostMicros.default, limits?.maxCostMicros ?? Infinity);
  return { ttlMinutes: String(SPAWN_BOUNDS.ttlSeconds.default / 60), maxInputTokens: String(input), maxOutputTokens: String(output), maxCostUsd: String(cost / 1_000_000) };
}

export type DraftErrors = Partial<Record<keyof RunAgentDraft, string>>;

function wholeNumber(value: string): number | undefined {
  return /^\d+$/.test(value.trim()) ? Number(value.trim()) : undefined;
}

/** Validates a draft against the contract bounds and the selected profile; returns the body or the errors. */
export function buildSpawnBody(draft: RunAgentDraft, profile: ModelProfile | undefined, idempotencyKey: string): { body: RunAgentBody; errors?: undefined } | { body?: undefined; errors: DraftErrors } {
  const errors: DraftErrors = {};
  if (!draft.workspaceId) errors.workspaceId = 'Choose a workspace with No network.';
  if (!profile) errors.profileId = 'Choose an active model profile.';
  if (draft.prompt.trim().length === 0) errors.prompt = 'Describe the task for the agent.';
  else if (utf8Bytes(draft.prompt) > SPAWN_BOUNDS.promptBytes) errors.prompt = `The task can be at most ${SPAWN_BOUNDS.promptBytes.toLocaleString()} bytes.`;
  const ceiling = new Set(profile?.activeRevision?.maxProxyOperations ?? []);
  if (draft.operations.length === 0) errors.operations = 'Grant at least one operation.';
  else if (profile && draft.operations.some((operation) => !ceiling.has(operation))) errors.operations = 'An operation is outside this profile\'s ceiling.';
  const limits = profile?.activeRevision?.limits;

  const ttlMinutes = wholeNumber(draft.ttlMinutes);
  const ttlSeconds = ttlMinutes === undefined ? undefined : ttlMinutes * 60;
  if (ttlSeconds === undefined || ttlSeconds < SPAWN_BOUNDS.ttlSeconds.min || ttlSeconds > SPAWN_BOUNDS.ttlSeconds.max) errors.ttlMinutes = 'Enter 1 to 1,440 minutes.';
  const maxInputTokens = wholeNumber(draft.maxInputTokens);
  if (maxInputTokens === undefined || maxInputTokens < 1 || maxInputTokens > Math.min(SPAWN_BOUNDS.maxInputTokens.max, limits?.maxInputTokens ?? Infinity)) {
    errors.maxInputTokens = `Enter 1 to ${formatNumber(Math.min(SPAWN_BOUNDS.maxInputTokens.max, limits?.maxInputTokens ?? Infinity))} tokens.`;
  }
  const maxOutputTokens = wholeNumber(draft.maxOutputTokens);
  if (maxOutputTokens === undefined || maxOutputTokens < 1 || maxOutputTokens > Math.min(SPAWN_BOUNDS.maxOutputTokens.max, limits?.maxOutputTokens ?? Infinity)) {
    errors.maxOutputTokens = `Enter 1 to ${formatNumber(Math.min(SPAWN_BOUNDS.maxOutputTokens.max, limits?.maxOutputTokens ?? Infinity))} tokens.`;
  }
  const costCeiling = Math.min(SPAWN_BOUNDS.maxCostMicros.max, limits?.maxCostMicros ?? Infinity);
  const costText = draft.maxCostUsd.trim();
  const maxCostMicros = /^\d+(\.\d{1,6})?$/.test(costText) ? Math.round(Number(costText) * 1_000_000) : undefined;
  if (maxCostMicros === undefined || maxCostMicros > costCeiling) errors.maxCostUsd = `Enter an amount from $0 to ${formatCostMicros(costCeiling)}.`;

  if (Object.keys(errors).length > 0 || !profile || ttlSeconds === undefined || maxInputTokens === undefined || maxOutputTokens === undefined || maxCostMicros === undefined) {
    return { errors };
  }
  return {
    body: {
      prompt: draft.prompt,
      // The revision previewed is the revision run: the runner resolves an ACTIVE profile by its id or
      // by its current revision id, so a profile edited after the preview is refused, not silently swapped.
      profileId: profile.activeRevisionId ?? profile.id,
      proxyOperations: SPAWNABLE_OPERATIONS.filter((operation) => draft.operations.includes(operation)),
      idempotencyKey,
      ttlSeconds,
      maxInputTokens,
      maxOutputTokens,
      maxCostMicros,
      // Omitted rather than defaulted: the contract keeps the idempotency payload of a default run unchanged.
      ...(draft.runtime !== DEFAULT_ENGINE ? { runtime: draft.runtime } : {}),
      ...(draft.accountConnectionId !== '' ? { accountConnectionId: draft.accountConnectionId } : {})
    }
  };
}

/**
 * The highest price per million tokens any input or output token of this level can be billed at,
 * or undefined when the level has no list price. Input tokens may be billed as uncached input, a
 * cached read or a cache write, so input takes the highest of the three. An unknown cache price is
 * resolved the way the runner does, never as free: a cached read at the input price, a cache write
 * at twice the input price (the runner charges that for providers that bill cache writes, otherwise
 * the input price, so twice the input price bounds both).
 */
function highestLevelPrices(level: PriceLevel): { input: number; output: number } | undefined {
  const input = level.inputMicrosPerMillionTokens;
  const output = level.outputMicrosPerMillionTokens;
  if (typeof input !== 'number' || typeof output !== 'number') return undefined;
  const cacheRead = typeof level.cacheReadMicrosPerMillionTokens === 'number' ? level.cacheReadMicrosPerMillionTokens : input;
  const cacheWrite = typeof level.cacheWriteMicrosPerMillionTokens === 'number' ? level.cacheWriteMicrosPerMillionTokens : input * 2;
  return { input: Math.max(input, cacheRead, cacheWrite), output };
}

/**
 * What the caps can cost at this revision's list prices: every input token at the highest
 * input-side price and every output token at the highest output price, across the base prices and
 * every prompt-size tier a request of this run can reach. A tier whose threshold is above both the
 * run's input cap and the profile's per-request input limit never applies, so it is skipped. When a
 * list price is missing there is no figure (undefined). This is not a bound on what the gateway
 * charges: it charges a provider-reported cost when that is higher and rounds each request up. The
 * hard ceiling is `maxCostMicros`, where the gateway stops the run.
 */
export function listPriceCostMicros(body: Pick<RunAgentBody, 'maxInputTokens' | 'maxOutputTokens'>, profile: ModelProfile): number | undefined {
  const pricing = profile.activeRevision?.pricing;
  const reachable = Math.max(body.maxInputTokens, profile.activeRevision?.limits.maxInputTokens ?? Infinity);
  const tiers = (pricing?.tiers ?? []).filter((tier) => tier.minPromptTokens <= reachable);
  const levels = pricing ? [pricing, ...tiers].map(highestLevelPrices) : [undefined];
  if (!levels.every((level) => level !== undefined)) return undefined;
  const input = Math.max(...levels.map((level) => level.input));
  const output = Math.max(...levels.map((level) => level.output));
  return Math.ceil((body.maxInputTokens * input + body.maxOutputTokens * output) / 1_000_000);
}
