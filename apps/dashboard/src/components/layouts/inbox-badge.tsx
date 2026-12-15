import { useInboxStatus } from '@/lib/inbox-status';
import { cn } from '@/lib/utils';

/**
 * The unread count beside the Inbox nav entry (classic `updateInboxBadge`): shown only while
 * something is unread and notifications answered as on. It reads the shell's one status query,
 * which the inbox page updates after every list read and mark-read answer.
 */
export function InboxBadge({ collapsed }: { collapsed: boolean }) {
  const { data } = useInboxStatus();
  if (data?.availability !== 'enabled' || data.unread === 0) return null;
  return (
    <>
      <span
        aria-hidden="true"
        data-testid="inbox-badge"
        className={cn(
          'ml-auto rounded-full bg-primary px-1.5 text-[0.6875rem] leading-5 font-medium text-primary-foreground tabular-nums animate-in fade-in-0 motion-reduce:animate-none',
          collapsed && 'sr-only'
        )}
      >
        {data.unread}
      </span>
      <span className="sr-only">{`(${data.unread} unread)`}</span>
    </>
  );
}
