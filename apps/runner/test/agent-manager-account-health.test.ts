import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentAccountAdmissionPort } from '../src/agent-manager.js';
import { createAgentHarness, RecordScript, type AgentHarness } from './support/agent-runtime-fakes.js';

const harnesses: AgentHarness[] = [];
afterEach(async () => {
  for (const harness of harnesses.splice(0)) {
    await harness.manager.stop();
    harness.close();
  }
});

function harnessWith(observeTurn: NonNullable<AgentAccountAdmissionPort['observeTurn']>) {
  const port: AgentAccountAdmissionPort = {
    admissionEnabled: false,
    admission: {
      admit: () => { throw new Error('not admitted in this test'); },
      commit: () => undefined,
      assertStillUsable: () => undefined,
      activeRuns: () => []
    },
    projectOfWorkspace: () => null,
    observeTurn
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
