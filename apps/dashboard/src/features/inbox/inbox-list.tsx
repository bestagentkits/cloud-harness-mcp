import { InboxIcon } from 'lucide-react';
import { EmptyState } from '@/components/feedback/empty-state';
import { Button } from '@/components/ui/button';
import { DataTable } from '@/components/ui/data-table';
import { formatTime, isoTime } from '../shared/format';
import { StatusBadge } from '../shared/status-badge';
import { DELIVERY_TONES, deliveryText, markableId, type Notification, notificationKindLabel, relatedLinks, safeNotificationLink } from './inbox-model';

const LINK = 'underline underline-offset-2 hover:text-foreground';

/**
 * The title opens the notification's page only when its link is a relative `/dashboard` path.
 * It is a document link, not a client route: a page React does not serve yet (an automation
 * run) still opens, and the server answers it.
 */
function NotificationTitle({ notification }: { notification: Notification }) {
  const title = notification.title || 'Notification';
  const href = safeNotificationLink(notification.link);
  return href ? <a className={`font-medium ${LINK}`} href={href}>{title}</a> : <span className="font-medium">{title}</span>;
}

function NotificationCell({ notification }: { notification: Notification }) {
  const links = relatedLinks(notification);
  return (
    <div className="grid min-w-0 gap-1 py-1">
      <p className="flex flex-wrap items-center gap-2 break-words">
        {!notification.readAt ? <StatusBadge tone="info">Unread</StatusBadge> : null}
        <NotificationTitle notification={notification} />
      </p>
      <p className="text-xs text-muted-foreground">{notificationKindLabel(notification.kind)}</p>
      {links.length ? (
        <ul aria-label="Related links" className="flex flex-wrap gap-3 text-xs">
          {links.map((link) => (
            <li key={link.label}>
              {link.external
                ? <a className={LINK} href={link.href} target="_blank" rel="noopener noreferrer">{link.label}</a>
                : <a className={LINK} href={link.href}>{link.label}</a>}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function When({ value }: { value: string | undefined }) {
  const iso = isoTime(value);
  return iso ? <time dateTime={iso} className="whitespace-nowrap tabular-nums">{formatTime(value)}</time> : <span>unknown</span>;
}

/** The notification table, newest first; an empty inbox explains what lands here. */
export function InboxList({ notifications, unreadOnly, pendingId, onMarkRead }: {
  notifications: readonly Notification[];
  unreadOnly: boolean;
  pendingId: string | null;
  onMarkRead: (notification: Notification) => void;
}) {
  const empty = unreadOnly
    ? <EmptyState icon={InboxIcon} title="No unread notifications." description="Everything in your inbox has been read." />
    : <EmptyState icon={InboxIcon} title="Your inbox is empty." description="A notification arrives when an automation or a top-level agent finishes, or when a run is waiting for your approval." />;
  return (
    <DataTable
      caption={`${notifications.length} notification(s), newest first`}
      rows={notifications}
      rowKey={(notification) => notification.notificationId}
      empty={empty}
      columns={[
        { id: 'notification', header: 'Notification', cell: (notification) => <NotificationCell notification={notification} /> },
        { id: 'when', header: 'When', cell: (notification) => <When value={notification.createdAt} /> },
        {
          id: 'delivery', header: 'Delivery', cell: (notification) => (
            <ul aria-label="Delivery" className="flex flex-wrap gap-1">
              {(notification.deliveries ?? []).map((delivery, index) => (
                <li key={`${delivery.channel ?? ''}-${index}`}><StatusBadge tone={DELIVERY_TONES[delivery.state ?? ''] ?? 'neutral'}>{deliveryText(delivery)}</StatusBadge></li>
              ))}
            </ul>
          )
        },
        {
          id: 'actions', header: <span className="sr-only">Actions</span>, className: 'text-right', cell: (notification) => {
            const id = markableId(notification);
            if (!id) return null;
            const pending = pendingId === id;
            return (
              <Button
                size="sm"
                variant="outline"
                disabled={pending}
                aria-busy={pending || undefined}
                aria-label={`Mark read: ${notification.title || 'Notification'}`}
                onClick={() => onMarkRead(notification)}
              >
                {pending ? 'Marking…' : 'Mark read'}
              </Button>
            );
          }
        }
      ]}
    />
  );
}
