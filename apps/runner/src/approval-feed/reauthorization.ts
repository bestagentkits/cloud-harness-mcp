import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { emitApprovalEvent } from '../event-outbox.js';

/** A connection the owner must reconnect: one MCP gateway server's OAuth grant, or the GitHub user authorization. */
export type BrokenConnection = { type: 'mcp'; serverId: string } | { type: 'github_user' };

const connectionKey = (connection: BrokenConnection) => (connection.type === 'mcp' ? `mcp:${connection.serverId}` : 'github_user');

/** A stable item id for one broken connection of one principal; derived, so it needs no table. */
export function reauthorizationItemId(principalId: string, connection: BrokenConnection): string {
  return `rea_${createHash('sha256').update(`${principalId}\u0000${connectionKey(connection)}`).digest('hex').slice(0, 32)}`;
}

/**
 * Announces that a connection just broke (`cloudharness.approval.requested`). Run it inside the transition
 * into the broken state; `at` is that transition's time, so a connection that breaks again later is a new event.
 */
export function emitReauthorizationRequested(database: DatabaseSync, principalId: string, connection: BrokenConnection, at: number): void {
  emitApprovalEvent(database, principalId, {
    approvalId: reauthorizationItemId(principalId, connection),
    kind: 'reauthorization',
    subject: connection.type === 'mcp' ? { type: 'mcp_connection', id: connection.serverId } : { type: 'github_user', id: 'github' },
    workspaceId: null,
    dashboardUrl: connection.type === 'mcp' ? '/dashboard/mcp-servers' : '/dashboard/integrations/github',
    state: 'PENDING'
  }, at, at, String(at));
}
