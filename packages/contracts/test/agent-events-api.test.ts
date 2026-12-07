import { describe, expect, it } from 'vitest';
import {
  AGENT_EVENT_SCHEMA_VERSION,
  AgentAttemptIdSchema,
  AgentEventIdSchema,
  AgentEventSchema,
  AgentEventsDataSchema,
  AgentExecutionIdentitySchema,
  RunnerAgentsConfigSchema,
  TOOL_SCHEMA_BY_NAME
} from '../src/index.js';

const workspaceId = `ws_${'a'.repeat(24)}`;
const agentId = `agent_${'b'.repeat(24)}`;
const lineageRootId = `agent_${'c'.repeat(24)}`;
const attemptId = `att_${'1'.repeat(24)}`;
const eventId = `aev_${'2'.repeat(24)}`;

const identity = {
  missionId: null,
  lineageRootId,
  runId: lineageRootId,
  attemptId,
  agentId,
  generation: 1,
  workspaceId
};

describe('agent-events-api contracts (#416)', () => {
  it('validates canonical execution identity and rejects malformed attempt/event IDs', () => {
    expect(AgentExecutionIdentitySchema.parse(identity)).toEqual(identity);
    expect(AgentExecutionIdentitySchema.parse({ ...identity, missionId: 'mis_abc123' }).missionId).toBe('mis_abc123');
    expect(() => AgentExecutionIdentitySchema.parse({ ...identity, extra: true })).toThrow();
    expect(() => AgentAttemptIdSchema.parse('att_short')).toThrow();
    expect(() => AgentEventIdSchema.parse('aev_UPPERCASE00000000000000')).toThrow();
  });

  it('validates strict AgentEvent and AgentEventsData payloads', () => {
    const event = {
      schemaVersion: AGENT_EVENT_SCHEMA_VERSION,
      eventId,
      cursor: '0',
      nextCursor: '42',
      timestamp: '2026-12-04T10:00:00.000Z',
      source: 'runtime',
      type: 'lifecycle',
      ...identity,
      payload: { kind: 'lifecycle', phase: 'started' }
    };
    expect(AgentEventSchema.parse(event)).toEqual(event);
    expect(() => AgentEventSchema.parse({ ...event, schemaVersion: 2 })).toThrow();
    expect(() => AgentEventSchema.parse({ ...event, type: 'invalid_type' })).toThrow();
    expect(() => AgentEventSchema.parse({ ...event, ownerId: 'must-not-leak' })).toThrow();

    const page = {
      identity,
      cursor: '0',
      nextCursor: '42',
      retainedBaseCursor: '0',
      events: [event],
      truncated: false,
      hasMore: false
    };
    expect(AgentEventsDataSchema.parse(page)).toEqual(page);
    expect(() => AgentEventsDataSchema.parse({ ...page, cursor: '-1' })).toThrow();
  });

  it('defaults eventsV2Enabled to false and validates agent_events tool inputs', () => {
    const config = RunnerAgentsConfigSchema.parse({
      image: 'cloud-harness-agent:test',
      gatewayUrl: 'http://model-gateway:3210',
      profiles: [{
        id: 'default', displayName: 'Default', provider: 'test', model: 'test/model',
        inputMicrosPerMillionTokens: 1, outputMicrosPerMillionTokens: 1,
        maxInputTokens: 10_000, maxOutputTokens: 2_000, maxCostMicros: 1_000_000,
        maxProxyOperations: ['files_read']
      }]
    });
    expect(config.eventsV2Enabled).toBe(false);

    expect(TOOL_SCHEMA_BY_NAME.agent_events.parse({ workspaceId, agentId })).toEqual({
      workspaceId, agentId, cursor: '0', limit: 50, limitBytes: 65_536
    });
    expect(() => TOOL_SCHEMA_BY_NAME.agent_events.parse({ workspaceId, agentId, types: [] })).toThrow();
    expect(() => TOOL_SCHEMA_BY_NAME.agent_events.parse({ workspaceId, agentId, types: ['tool', 'tool'] })).toThrow();
    expect(() => TOOL_SCHEMA_BY_NAME.agent_events.parse({ workspaceId, agentId, limitBytes: 512 })).toThrow();
  });
});
