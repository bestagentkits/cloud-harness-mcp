import { describe, expect, it } from 'vitest';
import { AgentCancelDataSchema, AgentMessageDataSchema } from '../src/runner-api.js';

const AGENT_ID = 'agent_aaaaaaaaaaaaaaaaaaaa';

describe('agent lifecycle-command receipts', () => {
  it('accepts a cancel result with or without receipts', () => {
    const base = { agentId: AGENT_ID, status: 'CANCELLED', affectedAgentIds: [AGENT_ID] };
    expect(AgentCancelDataSchema.safeParse(base).success).toBe(true);
    expect(AgentCancelDataSchema.safeParse({ ...base, receipts: [{ agentId: AGENT_ID, state: 'APPLIED' }] }).success).toBe(true);
    expect(AgentCancelDataSchema.safeParse({ ...base, receipts: [{ agentId: AGENT_ID, state: 'DONE' }] }).success).toBe(false);
    expect(AgentCancelDataSchema.safeParse({ ...base, receipts: [{ agentId: AGENT_ID, state: 'APPLIED', extra: 1 }] }).success).toBe(false);
  });

  it('accepts every receipt state on a message result', () => {
    for (const state of ['RESERVED', 'SENT', 'ACKNOWLEDGED', 'APPLIED', 'REJECTED', 'UNKNOWN']) {
      const parsed = AgentMessageDataSchema.safeParse({ agentId: AGENT_ID, idempotencyKey: 'message-key-1', state, replayed: false });
      expect(parsed.success, state).toBe(true);
    }
  });
});
