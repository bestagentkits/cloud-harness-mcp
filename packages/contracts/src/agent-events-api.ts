import { z } from 'zod';
import { AgentIdSchema, WorkspaceIdSchema } from './identifiers.js';

/**
 * Canonical typed agent event stream contract (#416) and shared execution identity contract
 * consumed by #416 events and #682 checkpoints.
 *
 * Cursors are nonnegative decimal byte offsets directly backed by `agent_log_watermarks` /
 * `agent_log_chunks` rather than page-relative sequence numbers, so retention eviction shifts
 * `retainedBaseCursor` and sets `truncated: true` without renumbering surviving events.
 */
export const AGENT_EVENT_SCHEMA_VERSION = 1 as const;

const instant = z.iso.datetime({ offset: true });
const decimalCursor = z.string().regex(/^(?:0|[1-9]\d*)$/);

export const AgentAttemptIdSchema = z.string().regex(/^att_[a-f0-9]{24}$/u);
export const AgentEventIdSchema = z.string().regex(/^aev_[a-f0-9]{24}$/u);

/**
 * Shared execution identity across runs, attempts, events (#416), and checkpoints (#682).
 *
 * - `missionId`: nullable until Phase 4 mission records exist.
 * - `lineageRootId`: the spend (budget) lineage, shared across `continueFrom` chains and
 *   `parentAgentId` trees. It attributes cumulative cost; it is not a run and no tool addresses one by it.
 * - `runId`: the run (ADR 0017): the root agent of the `continueFrom` chain, so a run lies inside
 *   one session. `agent_events` sets it so; checkpoints still record the spend lineage root here,
 *   which differs only for a delegated child, until they are aligned (#879).
 * - `attemptId`: deterministic ID for `(agentId, generation)` (`att_<sha256 prefix>`).
 */
export const AgentExecutionIdentitySchema = z.object({
  missionId: z.string().min(1).max(128).nullable(),
  lineageRootId: AgentIdSchema,
  runId: AgentIdSchema,
  attemptId: AgentAttemptIdSchema,
  agentId: AgentIdSchema,
  generation: z.number().int().positive(),
  workspaceId: WorkspaceIdSchema
}).strict();

export const AgentEventSourceSchema = z.enum(['runtime', 'runner', 'governance', 'system']);

export const AgentEventTypeSchema = z.enum([
  'lifecycle',
  'text_delta',
  'tool',
  'queue',
  'notice',
  'repository_context',
  'project_knowledge',
  'stderr',
  'gate_decision',
  'unknown'
]);

export const AgentEventSchema = z.object({
  schemaVersion: z.literal(AGENT_EVENT_SCHEMA_VERSION),
  eventId: AgentEventIdSchema,
  cursor: decimalCursor,
  nextCursor: decimalCursor,
  timestamp: instant,
  source: AgentEventSourceSchema,
  type: AgentEventTypeSchema,
  ...AgentExecutionIdentitySchema.shape,
  payload: z.record(z.string(), z.unknown())
}).strict();

export const AgentEventsDataSchema = z.object({
  identity: AgentExecutionIdentitySchema,
  cursor: decimalCursor,
  nextCursor: decimalCursor,
  retainedBaseCursor: decimalCursor,
  events: z.array(AgentEventSchema).max(200),
  truncated: z.boolean(),
  hasMore: z.boolean()
}).strict();

export type AgentAttemptId = z.infer<typeof AgentAttemptIdSchema>;
export type AgentEventId = z.infer<typeof AgentEventIdSchema>;
export type AgentExecutionIdentity = z.infer<typeof AgentExecutionIdentitySchema>;
export type AgentEventSource = z.infer<typeof AgentEventSourceSchema>;
export type AgentEventType = z.infer<typeof AgentEventTypeSchema>;
export type AgentEvent = z.infer<typeof AgentEventSchema>;
export type AgentEventsData = z.infer<typeof AgentEventsDataSchema>;
