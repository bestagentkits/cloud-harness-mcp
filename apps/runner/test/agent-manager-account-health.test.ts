import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentUpstreamFaultsSchema } from '../src/agent-gateway-control.js';
import type { AgentAccountAdmissionPort } from '../src/agent-manager.js';
import { createAgentHarness, RecordScript, type AgentHarness } from './support/agent-runtime-fakes.js';

const harnesses: AgentHarness[] = [];
afterEach(async () => {
  for (const harness of harnesses.splice(0)) {
    await harness.manager.stop();
    harness.close();
  }
});

function harnessWith(
  observeTurn: NonNullable<AgentAccountAdmissionPort['observeTurn']>,
  relayUpstreamStatuses?: AgentAccountAdmissionPort['relayUpstreamStatuses']
) {
  const port: AgentAccountAdmissionPort = {
    admissionEnabled: false,
    admission: {
      admit: () => { throw new Error('not admitted in this test'); },
      commit: () => undefined,
      assertStillUsable: () => undefined,
      activeRuns: () => []
    },
    projectOfWorkspace: () => null,
    observeTurn,
    ...(relayUpstreamStatuses ? { relayUpstreamStatuses } : {})
  };
  const harness = createAgentHarness({ dependencies: { accountAdmission: port } });
  harnesses.push(harness);
  return harness;
}

describe('agent manager account health hook', () => {
  it('passes each turn end, and only turn ends, to the account health port', async () => {
    const observeTurn = vi.fn();
    const harness = harnessWith(observeTurn);
    const agentId = await harness.spawn();
    await harness.waitForStatus(agentId, 'RUNNING');
    harness.send(agentId, new RecordScript()
      .turn({ outcome: 'error', errorClass: 'rate_limit', textDeltas: ['partial'] })
      .turn({ outcome: 'stop' }));
    await vi.waitFor(() => expect(observeTurn).toHaveBeenCalledTimes(2));
    expect(observeTurn.mock.calls).toEqual([
      [harness.ownerId, agentId, 1, { outcome: 'error', errorClass: 'rate_limit' }],
      [harness.ownerId, agentId, 1, { outcome: 'stop', errorClass: undefined }]
    ]);
  });

  it('keeps the run going when the health port throws', async () => {
    const observeTurn = vi.fn(() => { throw new Error('health store unavailable'); });
    const harness = harnessWith(observeTurn);
    const agentId = await harness.spawn();
    await harness.waitForStatus(agentId, 'RUNNING');
    harness.send(agentId, new RecordScript().turn({ outcome: 'error', errorClass: 'server' }).terminal('SUCCEEDED'));
    await harness.waitForStatus(agentId, 'SUCCEEDED');
    expect(observeTurn).toHaveBeenCalledTimes(1);
  });
});

describe('agent manager gateway fault relay', () => {
  it('accepts only bounded provider 5xx entries from the gateway', () => {
    const fault = (status: number) => ({ sequence: 1, profileId: 'p', status, at: 1 });
    expect(AgentUpstreamFaultsSchema.safeParse({ sequence: 1, faults: [fault(503)] }).success).toBe(true);
    for (const status of [429, 499, 600, 503.5]) expect(AgentUpstreamFaultsSchema.safeParse({ sequence: 1, faults: [fault(status)] }).success).toBe(false);
    expect(AgentUpstreamFaultsSchema.safeParse({ sequence: 1, faults: Array.from({ length: 65 }, () => fault(503)) }).success).toBe(false);
    expect(AgentUpstreamFaultsSchema.safeParse({ sequence: -1, faults: [] }).success).toBe(false);
  });

  function relayingHarness() {
    const relayed: number[][] = [];
    const relay = vi.fn(async (_ownerId: string, _agentId: string, _generation: number, read: () => Promise<readonly number[]>) => {
      relayed.push([...await read()]);
    });
    const harness = harnessWith(vi.fn(), relay);
    return { harness, relay, relayed };
  }

  it('relays the gateway\'s 5xx statuses for the run\'s own profile after a failed turn, reading each once', async () => {
    const { harness, relay, relayed } = relayingHarness();
    const agentId = await harness.spawn();
    await harness.waitForStatus(agentId, 'RUNNING');
    const { leaseId, profileId } = harness.gateway.issued[0]!;
    harness.gateway.faults.set(leaseId, [
      { sequence: 1, profileId, status: 503, at: Date.now() },
      { sequence: 2, profileId: 'failover-target', status: 502, at: Date.now() },
      // Older than a breaker streak: it could only revive a streak that already lapsed.
      { sequence: 3, profileId, status: 500, at: Date.now() - 16 * 60_000 }
    ]);
    harness.send(agentId, new RecordScript().turn({ outcome: 'error', errorClass: 'server' }));
    await vi.waitFor(() => expect(relayed).toEqual([[503]]));
    expect(relay.mock.calls[0]?.slice(0, 3)).toEqual([harness.ownerId, agentId, 1]);
    harness.send(agentId, new RecordScript().turn({ outcome: 'error', errorClass: 'server' }));
    await vi.waitFor(() => expect(harness.gateway.faultReads).toEqual([{ leaseId, after: 0 }, { leaseId, after: 3 }]));
  });

  it('reads nothing after a locally cancelled turn', async () => {
    const { harness, relay } = relayingHarness();
    const agentId = await harness.spawn();
    await harness.waitForStatus(agentId, 'RUNNING');
    harness.send(agentId, new RecordScript().turn({ outcome: 'aborted', errorClass: 'aborted' }).turn({ outcome: 'error', errorClass: 'server' }));
    await vi.waitFor(() => expect(relay).toHaveBeenCalledTimes(1));
    expect(harness.gateway.faultReads).toHaveLength(1);
  });

  it('reads nothing after a successful turn and ignores an upstream status the agent claims', async () => {
    const observeTurn = vi.fn();
    const relayed: number[][] = [];
    const harness = harnessWith(observeTurn, async (_o, _a, _g, read) => { relayed.push([...await read()]); });
    const agentId = await harness.spawn();
    await harness.waitForStatus(agentId, 'RUNNING');
    harness.send(agentId, new RecordScript()
      .turn({ outcome: 'stop', claimedUpstreamStatus: 503 })
      .turn({ outcome: 'error', errorClass: 'server', claimedUpstreamStatus: 503 }));
    await vi.waitFor(() => expect(relayed).toHaveLength(1));
    // The gateway recorded no fault, so the agent's claim relays nothing, and the turn signal carries none.
    expect(relayed).toEqual([[]]);
    expect(harness.gateway.faultReads).toHaveLength(1);
    expect(observeTurn.mock.calls.map((call) => call[3])).toEqual([
      { outcome: 'stop', errorClass: undefined },
      { outcome: 'error', errorClass: 'server' }
    ]);
  });
});
