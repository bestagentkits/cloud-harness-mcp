import { z } from 'zod';
import { AgentIsolationSchema, AgentMissionSummarySchema, AgentWorktreeStateSchema, AGENT_MISSION_LIMITS } from './agent-missions-api.js';
import { CapabilityPresetSchema } from './capability-presets.js';
import { AgentIdSchema } from './identifiers.js';
import {
  AgentBudgetSchema,
  AgentProxyOperationSchema,
  AgentStatusSchema,
  AgentTerminalReasonCodeSchema,
  type AgentProxyOperation
} from './runner-api.js';

/**
 * Brokered mission operations: a mission orchestrator agent spawns and inspects the members of its own
 * mission through its proxy. The runner forces the parent (the calling agent), the model profile, the
 * runtime and the idempotency key, so nothing the agent sends can widen the child; the child is then
 * admitted by the same narrowing, pool reservation and preset admission as an owner `agent_spawn`.
 * Verification, shipping and remediation have no proxy operation: `agent_verify` stays owner-driven.
 */
export const MISSION_PROXY_OPERATIONS = ['mission_spawn', 'mission_status'] as const satisfies readonly AgentProxyOperation[];
export type MissionProxyOperation = typeof MISSION_PROXY_OPERATIONS[number];

export function isMissionProxyOperation(operation: string): operation is MissionProxyOperation {
  return (MISSION_PROXY_OPERATIONS as readonly string[]).includes(operation);
}

const promptText = z.string().min(1).refine((value) => Buffer.byteLength(value, 'utf8') <= 131_072, 'prompt must be <= 131072 bytes');

/** What an agent may ask for a child. Strict: a profile, mission, ship, remediate or continuation field is refused. */
export const MissionSpawnToolInputSchema = z.object({
  prompt: promptText,
  proxyOperations: z.array(AgentProxyOperationSchema).min(1).max(AgentProxyOperationSchema.options.length)
    .refine((operations) => new Set(operations).size === operations.length, 'proxy operations must be unique'),
  ttlSeconds: AgentBudgetSchema.shape.ttlSeconds,
  maxOutputBytes: AgentBudgetSchema.shape.maxOutputBytes,
  maxInputTokens: AgentBudgetSchema.shape.maxInputTokens,
  maxOutputTokens: AgentBudgetSchema.shape.maxOutputTokens,
  maxCostMicros: AgentBudgetSchema.shape.maxCostMicros,
  isolation: AgentIsolationSchema.optional(),
  preset: CapabilityPresetSchema.optional()
}).strict();
export type MissionSpawnToolInput = z.infer<typeof MissionSpawnToolInputSchema>;

/** Omitted `agentId` lists every member of the caller's mission; a named agent must belong to it. */
export const MissionStatusToolInputSchema = z.object({
  agentId: AgentIdSchema.optional()
}).strict();

export const MISSION_PROXY_INPUT_SCHEMAS = {
  mission_spawn: MissionSpawnToolInputSchema,
  mission_status: MissionStatusToolInputSchema
} as const satisfies Record<MissionProxyOperation, z.ZodType>;

export const MissionSpawnToolResultSchema = z.object({
  agentId: AgentIdSchema,
  parentAgentId: AgentIdSchema,
  rootAgentId: AgentIdSchema,
  depth: z.number().int().min(1).max(AGENT_MISSION_LIMITS.maxBrokeredSpawnDepth),
  status: AgentStatusSchema,
  generation: z.number().int().positive(),
  replayed: z.boolean()
}).strict();

/**
 * One member as its mission's orchestrator sees it. It carries no profile, lease, terminal reason text,
 * log or spend lineage: only what an orchestrator needs to wait for, retry or narrow its children.
 */
export const MissionMemberViewSchema = z.object({
  agentId: AgentIdSchema,
  parentAgentId: AgentIdSchema.nullable(),
  isRoot: z.boolean(),
  status: AgentStatusSchema,
  generation: z.number().int().positive(),
  isolation: AgentIsolationSchema,
  worktree: z.object({
    branch: z.string().max(200),
    state: AgentWorktreeStateSchema
  }).strict().nullable(),
  proxyOperations: z.array(AgentProxyOperationSchema).max(AgentProxyOperationSchema.options.length),
  budget: AgentBudgetSchema,
  terminalReasonCode: AgentTerminalReasonCodeSchema.nullable(),
  outcomeUnknown: z.boolean(),
  createdAt: z.iso.datetime({ offset: true }),
  terminalAt: z.iso.datetime({ offset: true }).nullable()
}).strict();
export type MissionMemberView = z.infer<typeof MissionMemberViewSchema>;

export const MissionStatusToolResultSchema = z.object({
  mission: AgentMissionSummarySchema,
  members: z.array(MissionMemberViewSchema).max(AGENT_MISSION_LIMITS.maxReconciledMembers)
}).strict();
