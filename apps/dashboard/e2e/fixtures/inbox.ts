/**
 * Realistic inbox answers: the `NotificationSummarySchema` projection and the `inbox_list` data
 * (`packages/contracts/src/notifications-api.ts`). Hostile values stand in for anything a stored
 * row could carry if a schema ever regressed; the page must render them as text or drop them.
 */
export const HOSTILE = '<img src=x onerror=alert(1)>';
export const AT = '2026-10-20T09:30:00.000Z';
export const nid = (char: string) => `ntf_${char.repeat(32)}`;
export const WORKFLOW_ID = `wfl_${'d'.repeat(32)}`;
export const TRACE_ID = `trc_${'t'.repeat(24)}`;

export function notification(char: string, overrides: Record<string, unknown> = {}) {
  return {
    notificationId: nid(char),
    kind: 'automation.failed',
    subjectType: 'automation_workflow',
    subjectId: WORKFLOW_ID,
    title: `Automation failed: acme/widgets#${char.charCodeAt(0) - 90}`,
    link: `/dashboard/automations/runs/${WORKFLOW_ID}`,
    createdAt: AT,
    readAt: null,
    deliveries: [
      { channel: 'inbox', state: 'DELIVERED', attempts: 0, lastErrorClass: null, updatedAt: AT },
      { channel: 'mcp_event', state: 'FAILED', attempts: 5, lastErrorClass: 'http_5xx', updatedAt: AT }
    ],
    ...overrides
  };
}

/** The first page: an automation run with its related links, a read agent row, and hostile rows. */
export const FIRST_PAGE = {
  data: {
    notifications: [
      notification('a', {
        links: {
          source: 'https://github.com/acme/widgets/issues/7',
          trace: `/dashboard/traces/${TRACE_ID}`,
          pullRequest: 'https://github.com/acme/widgets/pull/12'
        }
      }),
      notification('b', {
        kind: 'agent.completed', subjectType: 'agent', subjectId: 'agent_1', title: 'Agent completed: fix the login form',
        link: '/dashboard/agents', readAt: '2026-10-20T09:31:00.000Z',
        deliveries: [{ channel: 'inbox', state: 'DELIVERED', attempts: 0, lastErrorClass: null, updatedAt: AT }, { channel: 'github', state: 'REVOKED', attempts: 0, lastErrorClass: null, updatedAt: AT }]
      }),
      notification('c', {
        kind: 'workflow.waiting_for_human', title: `Waiting for you ${HOSTILE}`, link: 'javascript:alert(1)',
        links: { source: 'javascript:alert(2)', trace: 'https://evil.example.test/dashboard/traces/x', pullRequest: 'https://user:token@github.com/acme/widgets/pull/1' }
      }),
      notification('e', { kind: 'approval.decided', title: 'Approval decided: push', link: '/dashboard/../api/v1/inbox' })
    ],
    nextCursor: 'cursor-page-2',
    unread: 3,
    readThrough: 41
  }
};

export const SECOND_PAGE = {
  data: { notifications: [notification('f', { title: 'Automation completed: acme/widgets#3', kind: 'automation.completed' })], nextCursor: null, unread: 3, readThrough: 57 }
};

/** After "Mark all read": a notification written meanwhile (after the watermark) stays unread. */
export const AFTER_MARK_ALL = {
  data: {
    notifications: [
      notification('g', { title: 'Agent failed: arrived while marking', kind: 'agent.failed', link: '/dashboard/agents' }),
      ...FIRST_PAGE.data.notifications.map((row) => ({ ...row, readAt: row.readAt ?? '2026-10-20T09:40:00.000Z' }))
    ],
    nextCursor: 'cursor-page-2',
    unread: 1,
    readThrough: 58
  }
};

export const STATUS_ON = { data: { enabled: true, unread: 3 } };
export const PREFERENCES = { data: { preferences: [{ channel: 'github', kind: 'agent.completed', enabled: false }] } };
