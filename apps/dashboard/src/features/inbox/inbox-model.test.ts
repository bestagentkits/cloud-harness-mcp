import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import { ApiError, ServerError } from '@/lib/api-client';
import {
  deliveryText, inboxPageFrom, isFeatureDisabled, markableId, markAllEnabled, type Notification, notificationKindLabel,
  preferenceMatrix, relatedLinks, safeExternalNotificationLink, safeNotificationLink
} from './inbox-model';
import { inboxListKey, markRowRead, rereadFirstPage } from './inbox-query';

const id = (char: string) => `ntf_${char.repeat(32)}`;
const notification = (overrides: Partial<Notification> = {}): Notification => ({
  notificationId: id('a'), kind: 'automation.failed', title: 'Automation failed: acme/widgets#7', link: '/dashboard/automations/runs/wfl_1',
  createdAt: '2026-10-20T00:00:00.000Z', readAt: null, deliveries: [], ...overrides
});

describe('notification links', () => {
  it('follows only relative /dashboard paths without dot segments', () => {
    expect(safeNotificationLink('/dashboard/approvals')).toBe('/dashboard/approvals');
    expect(safeNotificationLink('/dashboard/automations/runs/wfl_1')).toBe('/dashboard/automations/runs/wfl_1');
    for (const hostile of [
      'javascript:alert(1)', '//evil.example.com', 'https://evil.example.com/dashboard/approvals', '/dashboard/../api/v1/x', '/dashboard/./x',
      '/dashboardx', '/dashboard/a?b=1', '/dashboard/a#b', '/dashboard/a b', '/dashboard/%2e%2e/x', ' /dashboard', '/api/v1/inbox', `/dashboard/${'a'.repeat(300)}`,
      // Backslashes and control characters are the usual ways past a `//` check; a percent-encoded slash hides a segment.
      '/\\evil.example.com', '/dashboard\\..\\x', '/dashboard/a\\b', '/dashboard/a\tb', '/dashboard/a\nb', '/dashboard/a%2Fb', '/dashboard%2F..%2Fapi',
      undefined, null, 42
    ]) {
      expect(safeNotificationLink(hostile), String(hostile)).toBeNull();
    }
  });

  it('opens only canonical https links without credentials, query or fragment off-site', () => {
    expect(safeExternalNotificationLink('https://github.com/a/b/pull/1')).toBe('https://github.com/a/b/pull/1');
    for (const hostile of [
      'http://github.com/a/b/pull/1', 'https://github.com/a/b/pull/1#x', 'https://github.com/a/b/pull/1?token=x', 'https://user:token@github.com/a/b',
      'javascript:alert(1)', 'https://GitHub.com/a', 'data:text/html,x', '/dashboard/approvals',
      'https://github.com\\evil.example.com/a', 'https:\\\\evil.example.com/a', 'https://github.com/a\tb', 'https://github.com/a\nb'
    ]) {
      expect(safeExternalNotificationLink(hostile), hostile).toBeNull();
    }
  });

  it('keeps only the safe related links, labelled, and marks which leave the Dashboard', () => {
    expect(relatedLinks(notification({ links: {
      source: 'https://github.com/acme/widgets/issues/7', trace: '/dashboard/traces/trc_abcdefghijklmnopqrstuvwxyz', pullRequest: 'https://github.com/acme/widgets/pull/12'
    } }))).toEqual([
      { label: 'Source', href: 'https://github.com/acme/widgets/issues/7', external: true },
      { label: 'Trace', href: '/dashboard/traces/trc_abcdefghijklmnopqrstuvwxyz', external: false },
      { label: 'Pull request', href: 'https://github.com/acme/widgets/pull/12', external: true }
    ]);
    expect(relatedLinks(notification({ links: { source: 'javascript:alert(1)', trace: 'https://evil.example.com/dashboard/traces/x', pullRequest: 'https://user:token@github.com/a/b/pull/1' } }))).toEqual([]);
    expect(relatedLinks(notification())).toEqual([]);
  });
});

describe('labels', () => {
  it('names kinds and states delivery in words', () => {
    expect(notificationKindLabel('workflow.waiting_for_human')).toBe('Waiting for you');
    expect(notificationKindLabel('<img src=x>')).toBe('Notification');
    expect(deliveryText({ channel: 'inbox', state: 'DELIVERED', lastErrorClass: null })).toBe('Inbox: delivered');
    expect(deliveryText({ channel: 'mcp_event', state: 'FAILED', lastErrorClass: 'http_5xx' })).toBe('MCP Events: failed (http_5xx)');
    expect(deliveryText({ channel: 'github', state: 'REVOKED' })).toBe('GitHub comment status: stopped');
    expect(deliveryText({ channel: 'future', state: 'NEW' })).toBe('future: unknown');
  });
});

describe('list pages', () => {
  it('reads a page and drops malformed rows, cursors and watermarks', () => {
    expect(inboxPageFrom({ data: { notifications: [notification(), { title: 'no id' }, null], nextCursor: 'abc', unread: 3, readThrough: 42 } }))
      .toEqual({ notifications: [notification()], nextCursor: 'abc', unread: 3, readThrough: 42 });
    expect(inboxPageFrom({ data: { notifications: 'x', nextCursor: '', unread: -1, readThrough: 0 } }))
      .toEqual({ notifications: [], nextCursor: null, unread: 0, readThrough: null });
    expect(inboxPageFrom(undefined)).toEqual({ notifications: [], nextCursor: null, unread: 0, readThrough: null });
  });

  it('offers mark read only on an unread row with a well-formed id', () => {
    expect(markableId(notification())).toBe(id('a'));
    expect(markableId(notification({ readAt: '2026-10-20T00:00:00.000Z' }))).toBeNull();
    expect(markableId(notification({ notificationId: 'ntf_"><img' }))).toBeNull();
  });

  it('never enables mark-all without something unread and a watermark', () => {
    expect(markAllEnabled(2, 9)).toBe(true);
    expect(markAllEnabled(0, 9)).toBe(false);
    expect(markAllEnabled(2, null)).toBe(false);
  });

  it('marks one loaded row read in place and records the new unread count on the first page', () => {
    const data = {
      pages: [
        { notifications: [notification()], nextCursor: 'c1', unread: 2, readThrough: 9 },
        { notifications: [notification({ notificationId: id('b') })], nextCursor: null, unread: 2, readThrough: 9 }
      ],
      pageParams: [undefined, 'c1']
    };
    const next = markRowRead(data, id('b'), 'now', 1);
    expect(next?.pages[0]?.unread).toBe(1);
    expect(next?.pages[0]?.notifications[0]?.readAt).toBeNull();
    expect(next?.pages[1]?.notifications[0]?.readAt).toBe('now');
    expect(markRowRead(undefined, id('b'), 'now', 1)).toBeUndefined();
  });

  it('re-reads only the first page after mark-all', async () => {
    const queryClient = new QueryClient();
    const key = inboxListKey(false);
    // The refetch sees the cache as it stands after the trim: one page left.
    queryClient.setQueryDefaults(key, { queryFn: () => queryClient.getQueryData(key) });
    queryClient.setQueryData(key, { pages: [{ notifications: [] }, { notifications: [] }], pageParams: [undefined, 'c1'] });
    await rereadFirstPage(queryClient, false);
    expect(queryClient.getQueryData<{ pageParams: unknown[] }>(key)?.pageParams).toEqual([undefined]);
  });
});

describe('preferences', () => {
  it('lists every switchable channel and kind, defaulting to on', () => {
    const matrix = preferenceMatrix([{ channel: 'github', kind: 'agent.failed', enabled: false }, { channel: 'inbox', kind: 'agent.failed', enabled: false }]);
    expect(matrix).toHaveLength(12);
    expect(matrix.filter((entry) => !entry.enabled)).toEqual([{ channel: 'github', kind: 'agent.failed', enabled: false }]);
    expect(matrix.some((entry) => (entry.channel as string) === 'inbox')).toBe(false);
    expect(preferenceMatrix(undefined).every((entry) => entry.enabled)).toBe(true);
  });

  it('tells a turned-off feature from an outage', () => {
    expect(isFeatureDisabled(new ServerError(503, 'off', 'feature_disabled'))).toBe(true);
    expect(isFeatureDisabled(new ServerError(503, 'down', 'unavailable'))).toBe(false);
    expect(isFeatureDisabled(new ApiError(400, 'bad'))).toBe(false);
    expect(isFeatureDisabled(new Error('x'))).toBe(false);
  });
});
