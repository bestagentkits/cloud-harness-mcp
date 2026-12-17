import { describe, expect, it } from 'vitest';
import { AgentContinuitySchema, AgentSessionIdSchema, AgentStatusDataSchema } from '../src/index.js';

const SESSION = `ses_${'a'.repeat(24)}`;
const compacted = {
  agentId: `agent_${'b'.repeat(24)}`,
  workspaceId: `ws_${'c'.repeat(24)}`,
  status: 'SUCCEEDED',
  generation: 1,
  compactedAt: '2026-12-17T00:00:00.000Z',
  expiresAt: '2026-12-18T00:00:00.000Z',
  compacted: true
};

describe('canonical agent session contract (ADR 0017)', () => {
  it('accepts only the ses_ form of a session ID', () => {
    expect(AgentSessionIdSchema.parse(SESSION)).toBe(SESSION);
    for (const bad of [`agent_${'a'.repeat(24)}`, `ses_${'A'.repeat(24)}`, `ses_${'a'.repeat(23)}`, '']) {
      expect(AgentSessionIdSchema.safeParse(bad).success).toBe(false);
    }
  });

  it('keeps the four continuity claims as separate required fields', () => {
    const claims = { sessionPersisted: true, sessionContinuable: true, runResumable: false, attemptRecoverable: false };
    expect(AgentContinuitySchema.parse(claims)).toEqual(claims);
    expect(AgentContinuitySchema.safeParse({ ...claims, attemptRecoverable: undefined }).success).toBe(false);
    expect(AgentContinuitySchema.safeParse({ ...claims, resumable: true }).success).toBe(false);
  });

  it('parses a compacted status with, without, or with a null session', () => {
    expect(AgentStatusDataSchema.safeParse(compacted).success).toBe(true);
    expect(AgentStatusDataSchema.safeParse({ ...compacted, sessionId: SESSION }).success).toBe(true);
    expect(AgentStatusDataSchema.safeParse({ ...compacted, sessionId: null }).success).toBe(true);
    expect(AgentStatusDataSchema.safeParse({ ...compacted, sessionId: 'ses_bad' }).success).toBe(false);
  });
});
