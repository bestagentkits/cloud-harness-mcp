import { createHash } from 'node:crypto';
import { AgentSessionIdSchema, type AgentSessionId } from '@cloud-harness/contracts';

/**
 * The canonical session ID of a conversation (ADR 0017): a pure function of the owning principal
 * and the root agent of its `continueFrom` chain. Being derived rather than allocated, it is the
 * same on every read, after a restart, and after a schema downgrade and re-upgrade, and it needs no
 * stored mapping while the agent rows exist. Only a compacted agent's tombstone stores it, because
 * compaction deletes the chain that derives it.
 */
export function agentSessionId(ownerId: string, rootAgentId: string): AgentSessionId {
  if (ownerId.length === 0 || rootAgentId.length === 0) throw new Error('agent session identity needs an owner and a root agent');
  const digest = createHash('sha256').update('cloud-harness.agent-session.v1\0').update(ownerId).update('\0').update(rootAgentId).digest('hex');
  return AgentSessionIdSchema.parse(`ses_${digest.slice(0, 24)}`);
}
