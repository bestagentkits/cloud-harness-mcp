import { describe, expect, it } from 'vitest';
import { mapDashboardData } from '../src/dashboard-response.js';

const AGENT = `agent_${'a'.repeat(24)}`;
const CHILD = `agent_${'c'.repeat(24)}`;

describe('dashboard lifecycle-command receipts', () => {
  it('passes the message receipt state through, including a state the Dashboard does not know yet', () => {
    expect(mapDashboardData('agent_message', { agentId: AGENT, idempotencyKey: 'msg-0001', state: 'ACKNOWLEDGED', replayed: true }))
      .toEqual({ agentId: AGENT, state: 'ACKNOWLEDGED', replayed: true });
    expect(mapDashboardData('agent_message', { agentId: AGENT, state: 'QUEUED_REMOTE', replayed: false }))
      .toMatchObject({ state: 'QUEUED_REMOTE' });
  });

  it('drops a malformed state instead of echoing it', () => {
    expect(mapDashboardData('agent_message', { agentId: AGENT, state: '<script>/var/lib/x', replayed: false })).not.toHaveProperty('state');
  });

  it('projects cancel receipts to agent id and state only', () => {
    const projected = mapDashboardData('agent_cancel', {
      agentId: AGENT, status: 'CANCELLING', affectedAgentIds: [CHILD, AGENT],
      receipts: [
        { agentId: CHILD, state: 'APPLIED', leaseToken: 'secret-lease', ownerId: 'owner-1', path: '/var/lib/jobs/x' },
        { agentId: AGENT, state: 'SENT' },
        { agentId: '../etc/passwd', state: 'APPLIED' },
        { agentId: AGENT, state: 'bad state' },
        null
      ]
    });
    expect(projected).toEqual({
      agentId: AGENT, status: 'CANCELLING', affectedAgentIds: [CHILD, AGENT],
      receipts: [{ agentId: CHILD, state: 'APPLIED' }, { agentId: AGENT, state: 'SENT' }]
    });
    expect(JSON.stringify(projected)).not.toMatch(/secret-lease|owner-1|\/var\/lib/u);
  });

  it('omits receipts when the runner sent none', () => {
    expect(mapDashboardData('agent_cancel', { agentId: AGENT, status: 'CANCELLED', affectedAgentIds: [] })).not.toHaveProperty('receipts');
  });

  it('projects agent_status command receipts to an allowlist without the idempotency key', () => {
    const projected = mapDashboardData('agent_status', {
      agentId: AGENT, status: 'RUNNING', ownerId: 'owner-1',
      commandReceipts: [
        { kind: 'message', mode: 'steer', idempotencyKey: 'msg-0001', generation: 1, state: 'REJECTED', createdAt: '2026-12-17T01:00:00.000Z', updatedAt: '2026-12-17T01:00:01.000Z', reason: 'x'.repeat(5_000), leaseToken: 'secret-lease' },
        { kind: 'cancel', generation: 1, state: 'SENT', createdAt: '2026-12-17T01:00:02.000Z', updatedAt: '2026-12-17T01:00:02.000Z', reason: null },
        { kind: 'shell', generation: 1, state: 'SENT', createdAt: '2026-12-17T01:00:02.000Z', updatedAt: '2026-12-17T01:00:02.000Z' },
        { kind: 'cancel', generation: 1, state: 'SENT', createdAt: '/var/lib/x', updatedAt: '2026-12-17T01:00:02.000Z' }
      ]
    }) as { commandReceipts: Array<Record<string, unknown>> };
    expect(projected.commandReceipts).toEqual([
      { kind: 'message', mode: 'steer', generation: 1, state: 'REJECTED', createdAt: '2026-12-17T01:00:00.000Z', updatedAt: '2026-12-17T01:00:01.000Z', reason: 'x'.repeat(1_024) },
      { kind: 'cancel', generation: 1, state: 'SENT', createdAt: '2026-12-17T01:00:02.000Z', updatedAt: '2026-12-17T01:00:02.000Z', reason: null }
    ]);
    expect(JSON.stringify(projected)).not.toMatch(/msg-0001|secret-lease|owner-1/u);
  });
});