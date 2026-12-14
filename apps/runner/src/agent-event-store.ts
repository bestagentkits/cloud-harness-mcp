import { createHash } from 'node:crypto';
import {
  AGENT_EVENT_SCHEMA_VERSION,
  AgentAttemptIdSchema,
  AgentEventIdSchema,
  AgentEventsDataSchema,
  AgentExecutionIdentitySchema,
  AgentIdSchema,
  HarnessError,
  WorkspaceIdSchema,
  type AgentAttemptId,
  type AgentEvent,
  type AgentEventId,
  type AgentEventSource,
  type AgentEventType,
  type AgentEventsData,
  type AgentExecutionIdentity,
  type GateDecision
} from '@cloud-harness/contracts';
import { AGENT_GOVERNANCE_PORTS_VERSION, type EventStore } from './agent-governance/ports.js';
import type { AgentStateRepository } from './agent-state-repository.js';

const MAX_SCAN_CHUNKS = 1_000;
const RUNTIME_EVENT_KINDS: ReadonlySet<AgentEventType> = new Set(['lifecycle', 'text_delta', 'tool', 'queue', 'notice']);

/** Deterministic attempt identifier for `(agentId, generation)`, stable across runner restarts. */
export function agentAttemptIdFor(agentId: string, generation: number): AgentAttemptId {
  const hash = createHash('sha256').update(`${agentId}:${generation}`).digest('hex').slice(0, 24);
  return AgentAttemptIdSchema.parse(`att_${hash}`);
}

/** Deterministic event identifier for one byte-range chunk on `(agentId, generation)`. */
export function agentEventIdFor(agentId: string, generation: number, cursorStart: number, cursorEnd: number): AgentEventId {
  const hash = createHash('sha256').update(`${agentId}|${generation}|${cursorStart}|${cursorEnd}`).digest('hex').slice(0, 24);
  return AgentEventIdSchema.parse(`aev_${hash}`);
}

/** Builds the canonical execution identity shared by #416 events and #682 checkpoints. */
export function buildAgentExecutionIdentity(input: {
  agentId: string;
  generation: number;
  workspaceId: string;
  lineageRootId: string;
  missionId?: string | null;
}): AgentExecutionIdentity {
  const lineageRootId = AgentIdSchema.parse(input.lineageRootId);
  const agentId = AgentIdSchema.parse(input.agentId);
  return AgentExecutionIdentitySchema.parse({
    missionId: input.missionId ?? null,
    lineageRootId,
    runId: lineageRootId,
    attemptId: agentAttemptIdFor(agentId, input.generation),
    agentId,
    generation: input.generation,
    workspaceId: WorkspaceIdSchema.parse(input.workspaceId)
  });
}

function parseJsonObject(raw: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function classifyChunk(eventType: string, content: string): {
  source: AgentEventSource;
  type: AgentEventType;
  payload: Record<string, unknown>;
} {
  if (eventType === 'event') {
    const parsed = parseJsonObject(content);
    const kind = typeof parsed?.kind === 'string' ? parsed.kind as AgentEventType : undefined;
    if (parsed && kind && RUNTIME_EVENT_KINDS.has(kind)) {
      return { source: 'runtime', type: kind, payload: parsed };
    }
    return { source: 'runtime', type: 'unknown', payload: parsed ? { parsed } : { raw: content } };
  }
  if (eventType === 'repository_context') {
    const parsed = parseJsonObject(content);
    return { source: 'runner', type: 'repository_context', payload: parsed ?? { text: content } };
  }
  if (eventType === 'project_knowledge') {
    const parsed = parseJsonObject(content);
    return { source: 'runner', type: 'project_knowledge', payload: parsed ?? { text: content } };
  }
  if (eventType === 'stderr') {
    return { source: 'runtime', type: 'stderr', payload: { text: content } };
  }
  if (eventType === 'gate_decision') {
    const parsed = parseJsonObject(content);
    return { source: 'governance', type: 'gate_decision', payload: parsed ?? { text: content } };
  }
  return { source: 'system', type: 'unknown', payload: { rawType: eventType, text: content } };
}

export type AgentEventsReadRequest = {
  ownerId: string;
  workspaceId: string;
  agentId: string;
  generation: number;
  lineageRootId: string;
  missionId?: string | null;
  cursor: string;
  limit: number;
  limitBytes: number;
  types?: readonly AgentEventType[] | undefined;
};

/**
 * Canonical `EventStore` port implementation (#416) backed by the existing `agent_log_watermarks`
 * and `agent_log_chunks` tables in `AgentStateRepository`.
 *
 * Does not fork `AgentTraceStore`: traces remain span-level KPI telemetry while this store owns
 * the replayable, cursor-addressed event stream and governance append port.
 */
export class AgentEventStore implements EventStore {
  readonly contractVersion = AGENT_GOVERNANCE_PORTS_VERSION;

  constructor(private readonly repository: AgentStateRepository) {}

  /**
   * Appends a governance/gate event onto the agent's `agent_log_watermarks` stream without
   * charging `agent.max_output_bytes`. Scoped strictly to `event.principalId`.
   */
  append(event: { principalId: string; runId: string; type: string; decision?: GateDecision; occurredAt: number }): void {
    const eventType = event.type.trim();
    if (eventType.length === 0 || eventType.length > 128) {
      throw new HarnessError('INVALID_INPUT', 'agent event type must be between 1 and 128 characters');
    }
    const record = this.repository.findAgentForPrincipal(event.principalId, event.runId);
    if (!record) {
      throw new HarnessError('NOT_FOUND', 'agent was not found', 404, false);
    }
    const payload = JSON.stringify({
      eventType,
      ...(event.decision !== undefined ? { decision: event.decision } : {})
    });
    this.repository.appendSystemEvent(
      record.ownerId,
      record.workspaceId,
      record.id,
      record.generation,
      'gate_decision',
      payload,
      event.occurredAt
    );
  }

  /**
   * Projects a bounded, replayable page of canonical `AgentEvent` records from the agent's
   * `agent_log_watermarks` / `agent_log_chunks` stream.
   *
   * When a `types` filter is supplied, `nextCursor` always advances to the last scanned chunk's
   * `cursorEnd` (up to `MAX_SCAN_CHUNKS`), guaranteeing forward progress even across dense spans
   * of skipped events such as `text_delta`.
   */
  readPage(input: AgentEventsReadRequest): AgentEventsData {
    if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 200) {
      throw new HarnessError('INVALID_INPUT', 'agent event page limit is out of bounds');
    }
    if (!Number.isInteger(input.limitBytes) || input.limitBytes < 1_024 || input.limitBytes > 262_144) {
      throw new HarnessError('INVALID_INPUT', 'agent event page byte bound is out of bounds');
    }
    const identity = buildAgentExecutionIdentity({
      agentId: input.agentId,
      generation: input.generation,
      workspaceId: input.workspaceId,
      lineageRootId: input.lineageRootId,
      missionId: input.missionId ?? null
    });
    const window = this.repository.readLogChunkWindow(
      input.ownerId,
      input.workspaceId,
      input.agentId,
      input.generation,
      input.cursor,
      MAX_SCAN_CHUNKS
    );
    const typeFilter = input.types ? new Set<AgentEventType>(input.types) : undefined;
    const events: AgentEvent[] = [];
    let returnedBytes = 0;
    let scannedCursor = window.start;

    for (const row of window.rows) {
      const classified = classifyChunk(row.eventType, row.content);
      if (typeFilter && !typeFilter.has(classified.type)) {
        scannedCursor = row.cursorEnd;
        continue;
      }
      if (events.length >= input.limit || (events.length > 0 && returnedBytes + row.byteLength > input.limitBytes)) {
        break;
      }
      events.push({
        schemaVersion: AGENT_EVENT_SCHEMA_VERSION,
        eventId: agentEventIdFor(identity.agentId, identity.generation, row.cursorStart, row.cursorEnd),
        cursor: String(row.cursorStart),
        nextCursor: String(row.cursorEnd),
        timestamp: new Date(row.createdAt).toISOString(),
        source: classified.source,
        type: classified.type,
        ...identity,
        payload: classified.payload
      });
      returnedBytes += row.byteLength;
      scannedCursor = row.cursorEnd;
    }

    const nextCursor = String(scannedCursor);
    return AgentEventsDataSchema.parse({
      identity,
      cursor: String(window.start),
      nextCursor,
      retainedBaseCursor: String(window.retainedBaseCursor),
      events,
      truncated: window.requested < window.retainedBaseCursor,
      hasMore: scannedCursor < window.watermarkNextCursor
    });
  }
}
