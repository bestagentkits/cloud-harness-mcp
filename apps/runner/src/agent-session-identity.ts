import { createHash } from 'node:crypto';
import { AgentSessionIdSchema, type AgentSessionId } from '@cloud-harness/contracts';

/**
 * The canonical session ID of a conversation (ADR 0017): a pure function of the owning principal
 * and the root agent of its `continueFrom` chain. It is computed once at spawn and stored with the
 * agent, because closing a workspace deletes the session rows that name a continuation's root, and
 * copied onto the tombstone at compaction. Being a pure function, the v21 migration reproduces it
 * for existing agents whose root is still recorded.
 */
export function agentSessionId(ownerId: string, rootAgentId: string): AgentSessionId {
  if (ownerId.length === 0 || rootAgentId.length === 0) throw new Error('agent session identity needs an owner and a root agent');
  const digest = createHash('sha256').update('cloud-harness.agent-session.v1\0').update(ownerId).update('\0').update(rootAgentId).digest('hex');
  return AgentSessionIdSchema.parse(`ses_${digest.slice(0, 24)}`);
}
