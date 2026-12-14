import { ApiError } from '@/lib/api-client';

/**
 * The notification inbox (`apps/api/src/dashboard-inbox-router.ts`, contract
 * `packages/contracts/src/notifications-api.ts`). Ported from the classic
 * `apps/api/dashboard/dashboard-inbox.js`: the same link rules, labels, page size and
 * mark-all watermark. Every value here is rendered as React text, never as markup.
 */

export const INBOX_PAGE_SIZE = 50;
const NOTIFICATION_ID = /^ntf_[a-f0-9]{32}$/;
const SAFE_LINK = /^\/dashboard(?:\/[A-Za-z0-9._~-]+)*\/?$/;
const MAX_LINK = 300;

/** Notification kinds, in the order the preferences table lists them. */
export const NOTIFICATION_KIND_LABELS = {
  'automation.completed': 'Automation completed',
  'automation.failed': 'Automation failed',
  'agent.completed': 'Agent completed',
  'agent.failed': 'Agent failed',
  'workflow.waiting_for_human': 'Waiting for you',
  'approval.decided': 'Approval decided'
} as const;
/** Channels a preference can switch; the inbox is always on. */
export const NOTIFICATION_CHANNEL_LABELS = { mcp_event: 'MCP Events', github: 'GitHub comment status' } as const;
const CHANNEL_LABELS: Record<string, string> = { inbox: 'Inbox', ...NOTIFICATION_CHANNEL_LABELS };
const DELIVERY_LABELS: Record<string, string> = { PENDING: 'pending', CLAIMED: 'sending', DELIVERED: 'delivered', FAILED: 'failed', REVOKED: 'stopped' };
export const DELIVERY_TONES: Record<string, 'neutral' | 'info' | 'success' | 'danger' | 'warning'> = {
  PENDING: 'neutral', CLAIMED: 'info', DELIVERED: 'success', FAILED: 'danger', REVOKED: 'neutral'
};

export type NotificationKind = keyof typeof NOTIFICATION_KIND_LABELS;
export type ConfigurableChannel = keyof typeof NOTIFICATION_CHANNEL_LABELS;
export type NotificationDelivery = { channel?: string; state?: string; lastErrorClass?: string | null };
export type Notification = {
  notificationId: string;
  kind?: string;
  title?: string;
  link?: string | null;
  links?: { source?: string; trace?: string; pullRequest?: string };
  createdAt?: string;
  readAt?: string | null;
  deliveries?: NotificationDelivery[];
};
export type InboxPage = { notifications: Notification[]; nextCursor: string | null; unread: number; readThrough: number | null };
export type NotificationPreference = { channel: ConfigurableChannel; kind: NotificationKind; enabled: boolean };

export function notificationKindLabel(kind: unknown): string {
  return typeof kind === 'string' && kind in NOTIFICATION_KIND_LABELS ? NOTIFICATION_KIND_LABELS[kind as NotificationKind] : 'Notification';
}

export function deliveryText(delivery: NotificationDelivery): string {
  const channel = CHANNEL_LABELS[delivery.channel ?? ''] ?? delivery.channel ?? 'Channel';
  const state = DELIVERY_LABELS[delivery.state ?? ''] ?? 'unknown';
  return `${channel}: ${state}${delivery.lastErrorClass ? ` (${delivery.lastErrorClass})` : ''}`;
}

/** A link the inbox may navigate to: relative, under `/dashboard`, without dot segments (classic `safeNotificationLink`). */
export function safeNotificationLink(link: unknown): string | null {
  if (typeof link !== 'string' || link.length > MAX_LINK || !SAFE_LINK.test(link)) return null;
  return link.split('/').some((segment) => segment === '.' || segment === '..') ? null : link;
}

/** An off-site link the inbox may open: a canonical https URL with no user info, query or fragment. */
export function safeExternalNotificationLink(link: unknown): string | null {
  if (typeof link !== 'string' || link.length > MAX_LINK) return null;
  try {
    const url = new URL(link);
    return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash && url.href === link ? link : null;
  } catch {
    return null;
  }
}

/** The run's other deep links beside the title's link; only the safe ones survive. */
export function relatedLinks(notification: Notification): Array<{ label: string; href: string; external: boolean }> {
  const links = notification.links && typeof notification.links === 'object' ? notification.links : {};
  const candidates = [
    { label: 'Source', href: safeExternalNotificationLink(links.source), external: true },
    { label: 'Trace', href: safeNotificationLink(links.trace), external: false },
    { label: 'Pull request', href: safeExternalNotificationLink(links.pullRequest), external: true }
  ];
  return candidates.filter((link): link is { label: string; href: string; external: boolean } => link.href !== null);
}

/** Only a well-formed id can be marked read, so a crafted row can never put another value into the body. */
export function markableId(notification: Notification): string | null {
  return !notification.readAt && NOTIFICATION_ID.test(String(notification.notificationId)) ? notification.notificationId : null;
}

export const count = (value: unknown): number => (typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0);

/** Reads one list page; anything malformed becomes an empty page rather than a crash. */
export function inboxPageFrom(body: unknown): InboxPage {
  const data = body && typeof body === 'object' ? (body as { data?: unknown }).data : undefined;
  const record = data && typeof data === 'object' ? data as Record<string, unknown> : {};
  const notifications = Array.isArray(record.notifications)
    ? record.notifications.filter((item): item is Notification => Boolean(item) && typeof item === 'object' && typeof (item as Notification).notificationId === 'string')
    : [];
  const through = record.readThrough;
  return {
    notifications,
    nextCursor: typeof record.nextCursor === 'string' && record.nextCursor ? record.nextCursor : null,
    unread: count(record.unread),
    readThrough: typeof through === 'number' && Number.isSafeInteger(through) && through > 0 ? through : null
  };
}

/** Mark-all needs something unread and the server's watermark to bound it; it is never sent unbounded. */
export function markAllEnabled(unread: number, readThrough: number | null): boolean {
  return unread > 0 && readThrough !== null;
}

/** Every switchable (channel, kind) pair; a pair the server did not list defaults to on. */
export function preferenceMatrix(preferences: unknown): NotificationPreference[] {
  const list = Array.isArray(preferences) ? preferences as Array<Partial<NotificationPreference>> : [];
  const off = new Set(list.filter((entry) => entry?.enabled === false).map((entry) => `${entry.channel}:${entry.kind}`));
  return (Object.keys(NOTIFICATION_CHANNEL_LABELS) as ConfigurableChannel[]).flatMap((channel) =>
    (Object.keys(NOTIFICATION_KIND_LABELS) as NotificationKind[]).map((kind) => ({ channel, kind, enabled: !off.has(`${channel}:${kind}`) })));
}

export function preferencesFrom(body: unknown): NotificationPreference[] {
  const data = body && typeof body === 'object' ? (body as { data?: { preferences?: unknown } }).data : undefined;
  return preferenceMatrix(data?.preferences);
}

/** The BFF answers `503 feature_disabled` when the operator turned notifications off. */
export function isFeatureDisabled(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'feature_disabled';
}
