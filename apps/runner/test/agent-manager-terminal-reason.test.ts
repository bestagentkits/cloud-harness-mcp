import { afterEach, describe, expect, it } from 'vitest';
import { HarnessError } from '@cloud-harness/contracts';
import { redactSecrets } from '../src/typesafe-skill-suggester.js';
import { createAgentHarness, type AgentHarness } from './support/agent-runtime-fakes.js';

const SECRET = 'Q7wZr2Lp9XvK4mTn8BcY1dHs6JfG3aEu';
const harnesses: AgentHarness[] = [];
afterEach(async () => {
  for (const harness of harnesses.splice(0)) {
    await harness.manager.stop();
    harness.close();
  }
});

/** Fails the agent with a terminal reason; by default its secret straddles the 2,000-byte cut. */
async function failWithSecret(
  redactTerminalReason: (reason: string) => string | undefined,
  message = `${'x'.repeat(2_000 - 'dependency bootstrap failed: '.length - 10)}${SECRET} trailing text`
) {
  const harness = createAgentHarness({
    networkProfile: 'dependency-access',
    dependencies: {
      dependencyBootstrap: {
        prepare: async () => { throw new HarnessError('DEPENDENCY_EGRESS_UNAVAILABLE', message, 503, true); },
        release: async () => undefined
      },
      redactTerminalReason: (_record, reason) => redactTerminalReason(reason)
    }
  });
  harnesses.push(harness);
  const agentId = await harness.spawn({ dependencyBootstrap: 'lockfile' });
  await harness.waitForStatus(agentId, 'FAILED');
  return harness.repository.findAgent(harness.ownerId, harness.workspace.id, agentId)!.terminalReason ?? '';
}

describe('stored terminal reason', () => {
  it('is redacted whole before it is cut, so no fragment of a secret is stored', async () => {
    const stored = await failWithSecret((reason) => {
      const outcome = redactSecrets({ text: reason, secrets: () => ({ DEPLOY_TOKEN: SECRET }) });
      return outcome.ok ? outcome.text : undefined;
    });
    expect(Buffer.byteLength(stored, 'utf8')).toBeLessThanOrEqual(2_000);
    expect(stored).not.toContain(SECRET.slice(0, 6));
    expect(stored.startsWith('dependency bootstrap failed: ')).toBe(true);
  });

  it('is withheld when redaction fails or throws', async () => {
    expect(await failWithSecret(() => undefined)).toBe('terminal reason withheld: its secrets could not be redacted');
    expect(await failWithSecret(() => { throw new Error('secret store unavailable'); })).toBe('terminal reason withheld: its secrets could not be redacted');
  });

  it('is cut to 2,000 UTF-8 bytes on a code-point boundary when the reason is not ASCII', async () => {
    // 3,000 characters of two- and four-byte code points: a character cut would overrun the stored bound.
    const stored = await failWithSecret((reason) => reason, 'é🙂'.repeat(1_000));
    expect(stored.startsWith('dependency bootstrap failed: é🙂')).toBe(true);
    expect(Buffer.byteLength(stored, 'utf8')).toBeLessThanOrEqual(2_000);
    expect(Buffer.byteLength(stored, 'utf8')).toBeGreaterThan(1_990);
    expect(stored).not.toContain('\uFFFD');
    expect(stored).toBe(Buffer.from(stored, 'utf8').toString('utf8'));
  });
});
