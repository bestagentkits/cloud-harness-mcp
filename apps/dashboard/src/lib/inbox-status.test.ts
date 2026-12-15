import { QueryClient } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { INBOX_STATUS_KEY, inboxStatusFrom, navPageShown, readInboxStatus, setInboxDisabled, setInboxUnread } from './inbox-status';

afterEach(() => { vi.unstubAllGlobals(); });

function answer(status: number, body: unknown) {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(body, { status })));
}

describe('inbox status', () => {
  it('reads the status answer, treating anything unreadable as unavailable', () => {
    expect(inboxStatusFrom({ data: { enabled: true, unread: 3 } })).toEqual({ availability: 'enabled', unread: 3 });
    expect(inboxStatusFrom({ data: { enabled: true, unread: -2 } })).toEqual({ availability: 'enabled', unread: 0 });
    expect(inboxStatusFrom({ data: { enabled: false, unread: 4 } })).toEqual({ availability: 'disabled', unread: 0 });
    expect(inboxStatusFrom({ data: { items: [] } })).toEqual({ availability: 'unavailable', unread: 0 });
    expect(inboxStatusFrom(null)).toEqual({ availability: 'unavailable', unread: 0 });
  });

  it('hides only on the feature-disabled answer; any other failure is unavailable', async () => {
    answer(200, { data: { enabled: true, unread: 2 } });
    expect(await readInboxStatus()).toEqual({ availability: 'enabled', unread: 2 });
    answer(503, { error: 'feature_disabled', message: 'Notifications are disabled.' });
    expect(await readInboxStatus()).toEqual({ availability: 'disabled', unread: 0 });
    answer(503, { error: 'unavailable', message: 'Notifications are temporarily unavailable.' });
    expect(await readInboxStatus()).toEqual({ availability: 'unavailable', unread: 0 });
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('offline'); }));
    expect(await readInboxStatus()).toEqual({ availability: 'unavailable', unread: 0 });
  });

  it('shows a feature-gated nav entry only after an answer that is not "off"', () => {
    expect(navPageShown({}, undefined)).toBe(true);
    expect(navPageShown({ feature: 'notifications' }, undefined)).toBe(false);
    expect(navPageShown({ feature: 'notifications' }, { availability: 'disabled', unread: 0 })).toBe(false);
    expect(navPageShown({ feature: 'notifications' }, { availability: 'unavailable', unread: 0 })).toBe(true);
    expect(navPageShown({ feature: 'notifications' }, { availability: 'enabled', unread: 1 })).toBe(true);
  });

  it('lets the inbox page write the latest count, or the off answer, into the shared query', () => {
    const queryClient = new QueryClient();
    setInboxUnread(queryClient, 5);
    expect(queryClient.getQueryData(INBOX_STATUS_KEY)).toEqual({ availability: 'enabled', unread: 5 });
    setInboxDisabled(queryClient);
    expect(queryClient.getQueryData(INBOX_STATUS_KEY)).toEqual({ availability: 'disabled', unread: 0 });
  });
});
