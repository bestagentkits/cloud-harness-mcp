import { useSyncExternalStore } from 'react';
import { RESOURCE_ID_PATTERNS } from '@/app/page-registry';
import { bffPath } from '@/lib/bff-query';
import type { PreparedMutation, SchemaKit } from '@/lib/page-actions';
import type { Agent } from '@/features/agents/agent-model';

/**
 * Mission-backed chat: the assistant prepares a mission start (a root agent with a shared budget pool)
 * that the owner confirms like every other prepared request, and the pane then follows that mission.
 * The start goes through the one BFF route `POST /workspaces/:workspaceId/missions`, which takes only a
 * root mission in that workspace; status, members and budget come from the existing agent read.
 * Nothing here approves or bypasses anything: the runner's autonomy switch, policy gate and approvals
 * apply to every step the mission takes, and its held actions surface as approval cards.
 *
 * The tracked mission is kept in memory for this tab only: ids, never prompts, output or logs, and
 * nothing in browser storage.
 */

/**
 * Read-only tools a mission may use, plus spawning and reading its own members. The BFF route accepts
 * exactly this set or the edit set (`DASHBOARD_MISSION_*_OPERATIONS` in `apps/api/src/dashboard-router.ts`).
 */
export const MISSION_READ_OPERATIONS = ['files_list', 'files_read', 'grep_search', 'git_status', 'git_diff', 'git_log', 'mission_spawn', 'mission_status'] as const;
/** Edit access adds file writes and commands; the policy gate still decides each call. */
export const MISSION_EDIT_OPERATIONS = [...MISSION_READ_OPERATIONS, 'files_write', 'files_apply_patch', 'files_write_batch', 'files_mkdir', 'exec_run'] as const;

export const MISSION_LIMITS = {
  minBudgetUsd: 0.5, maxBudgetUsd: 1_000, defaultBudgetUsd: 5,
  minMinutes: 5, maxMinutes: 1_440, defaultMinutes: 60,
  maxChildren: 8, defaultChildren: 3,
  maxPromptChars: 8_000,
  /** Fixed token pools; the root agent reserves a quarter of each pool so children have room. */
  poolInputTokens: 2_000_000, poolOutputTokens: 200_000
} as const;

export type MissionAccess = 'read' | 'edit';
export type MissionStartArgs = { prompt: string; access?: MissionAccess; budgetUsd?: number; durationMinutes?: number; maxConcurrentChildren?: number };
export type TrackedMission = { agentId: string; workspaceId: string };

const DISPLAY_SAFE_PROMPT = /^[^\p{Cc}\p{Cf}]*$/u;

/** The prepare action's argument schema; `withWorkspace` adds the workspace id on pages without one. */
export function missionStartSchema(z: SchemaKit, withWorkspace: boolean) {
  const base = {
    prompt: z.string().trim().min(1).max(MISSION_LIMITS.maxPromptChars)
      // Newlines and tabs are fine in a task; other control and format characters are refused.
      .refine((value: string) => DISPLAY_SAFE_PROMPT.test(value.replace(/[\n\t]/gu, ' ')), 'must not contain control or format characters'),
    access: z.enum(['read', 'edit']).optional(),
    budgetUsd: z.number().min(MISSION_LIMITS.minBudgetUsd).max(MISSION_LIMITS.maxBudgetUsd).optional(),
    durationMinutes: z.number().int().min(MISSION_LIMITS.minMinutes).max(MISSION_LIMITS.maxMinutes).optional(),
    maxConcurrentChildren: z.number().int().min(1).max(MISSION_LIMITS.maxChildren).optional()
  };
  return withWorkspace
    ? z.object({ ...base, workspaceId: z.string().regex(RESOURCE_ID_PATTERNS.workspaceId) }).strict()
    : z.object(base).strict();
}

function newIdempotencyKey(): string {
  return `dashboard-mission-${globalThis.crypto.randomUUID()}`;
}

/** The exact request body the owner confirms; the BFF and the runner validate it again. */
export function missionStartBody(args: MissionStartArgs, idempotencyKey: string = newIdempotencyKey()): Record<string, unknown> {
  const access = args.access ?? 'read';
  const costMicros = Math.round((args.budgetUsd ?? MISSION_LIMITS.defaultBudgetUsd) * 1_000_000);
  const durationSeconds = (args.durationMinutes ?? MISSION_LIMITS.defaultMinutes) * 60;
  return {
    prompt: args.prompt.trim(),
    idempotencyKey,
    proxyOperations: [...(access === 'edit' ? MISSION_EDIT_OPERATIONS : MISSION_READ_OPERATIONS)],
    mission: {
      budget: {
        maxCostMicros: costMicros,
        maxInputTokens: MISSION_LIMITS.poolInputTokens,
        maxOutputTokens: MISSION_LIMITS.poolOutputTokens,
        maxDurationSeconds: durationSeconds,
        maxConcurrentChildren: args.maxConcurrentChildren ?? MISSION_LIMITS.defaultChildren
      }
    },
    ttlSeconds: durationSeconds,
    maxCostMicros: Math.floor(costMicros / 4),
    maxInputTokens: MISSION_LIMITS.poolInputTokens / 4,
    maxOutputTokens: MISSION_LIMITS.poolOutputTokens / 4
  };
}

export function missionsPath(workspaceId: string): string {
  return `${bffPath('workspaces', workspaceId)}/missions`;
}

function spawnedAgentId(response: unknown): string | undefined {
  const data = response && typeof response === 'object' && 'data' in response ? (response as { data: unknown }).data : response;
  const agentId = data && typeof data === 'object' ? (data as { agentId?: unknown }).agentId : undefined;
  return typeof agentId === 'string' && RESOURCE_ID_PATTERNS.agentId.test(agentId) ? agentId : undefined;
}

/** The prepared mission start shown in the confirmation dialog. */
export function prepareMissionStart(workspaceId: string, args: MissionStartArgs): PreparedMutation {
  if (!RESOURCE_ID_PATTERNS.workspaceId.test(workspaceId)) throw new Error('Open a workspace, or name one, before starting a mission.');
  const body = missionStartBody(args);
  const access = args.access ?? 'read';
  return {
    title: 'Start this mission?',
    description: `Starts a root agent in ${workspaceId} with a shared budget pool its helpers draw from. ${access === 'edit' ? 'It may edit files and run commands' : 'It may only read the workspace'}; the policy gate decides every action and held ones wait for you as approval cards.`,
    method: 'POST', path: missionsPath(workspaceId), body, confirmLabel: 'Start mission', destructive: false, target: workspaceId,
    summarize: (response) => {
      const agentId = spawnedAgentId(response);
      return agentId ? { agentId, workspaceId } : { workspaceId };
    },
    onSent: (response) => {
      const agentId = spawnedAgentId(response);
      if (agentId) trackMission({ agentId, workspaceId });
    },
    invalidate: ['/agents', `${bffPath('workspaces', workspaceId)}/agents`]
  };
}

// --- the tracked mission (memory only) ----------------------------------------------------

let tracked: TrackedMission | undefined;
const listeners = new Set<() => void>();

export function trackMission(next: TrackedMission | undefined): void {
  tracked = next;
  for (const listener of listeners) listener();
}

export function trackedMission(): TrackedMission | undefined {
  return tracked;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useTrackedMission(): TrackedMission | undefined {
  return useSyncExternalStore(subscribe, trackedMission, trackedMission);
}

/** Scalar status of a mission root for the assistant: ids, states and counts, never prompts or output. */
export function missionStatusSummary(agent: Agent | undefined): Record<string, unknown> {
  if (!agent) return { tracked: false };
  const mission = agent.mission;
  const scalar = (value: unknown) => (typeof value === 'number' || typeof value === 'string' ? value : undefined);
  return Object.fromEntries(Object.entries({
    tracked: true,
    agentId: agent.agentId,
    workspaceId: agent.workspaceId,
    status: agent.status,
    missionState: mission?.state,
    members: scalar(mission?.members),
    activeChildren: scalar(mission?.activeChildren),
    deadlineAt: mission?.deadlineAt,
    remainingCostMicros: scalar(mission?.remaining?.costMicros),
    maxCostMicros: scalar(mission?.budget?.maxCostMicros)
  }).filter(([, value]) => value !== undefined));
}
