import { useQuery, useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useState } from 'react';
import { ErrorState } from '@/components/feedback/error-state';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Skeleton } from '@/components/ui/skeleton';
import { mutationErrorText, useBffMutation } from '@/lib/bff-mutation';
import { Section } from '../shared/section';
import { type ConfigurableChannel, NOTIFICATION_CHANNEL_LABELS, NOTIFICATION_KIND_LABELS, type NotificationKind, type NotificationPreference } from './inbox-model';
import { inboxApi, preferencesQuery } from './inbox-query';

const CHANNELS = Object.entries(NOTIFICATION_CHANNEL_LABELS) as Array<[ConfigurableChannel, string]>;
const KINDS = Object.entries(NOTIFICATION_KIND_LABELS) as Array<[NotificationKind, string]>;
const keyOf = (channel: string, kind: string) => `${channel}:${kind}`;

/**
 * Per-kind delivery preferences (classic `renderInboxPreferences`): one checkbox per kind and
 * switchable channel. The inbox itself cannot be turned off, so it has no column. Saving sends
 * the whole matrix; the answer says how many pending deliveries a channel turned off stopped.
 */
export function InboxPreferences() {
  const queryClient = useQueryClient();
  const read = useQuery(preferencesQuery());
  const [draft, setDraft] = useState<Map<string, boolean> | null>(null);
  const save = useBffMutation({
    mutationFn: (preferences: NotificationPreference[]) => inboxApi.savePreferences(preferences),
    successToast: ({ revoked }) => (revoked > 0 ? `Preferences saved. ${revoked} pending delivery(ies) stopped.` : 'Preferences saved.'),
    onSuccess: ({ preferences }) => {
      queryClient.setQueryData(preferencesQuery().queryKey, preferences);
      setDraft(null);
    }
  });

  const server = new Map((read.data ?? []).map((preference) => [keyOf(preference.channel, preference.kind), preference.enabled]));
  const enabled = (channel: string, kind: string) => (draft ?? server).get(keyOf(channel, kind)) !== false;
  const toggle = (channel: string, kind: string, value: boolean) => setDraft((current) => new Map(current ?? server).set(keyOf(channel, kind), value));

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const preferences = CHANNELS.flatMap(([channel]) => KINDS.map(([kind]) => ({ channel, kind, enabled: enabled(channel, kind) })));
    void save.mutateAsync(preferences).catch(() => undefined);
  }

  return (
    <Section
      title="Delivery preferences"
      testId="inbox-preferences"
      description={<>The inbox always records every notification. Turning a channel off stops its pending deliveries. MCP Events reach only an active <code className="font-mono text-xs">cloudharness.notification.created</code> subscription; GitHub mirrors the comment an automation already posts.</>}
    >
      {read.isPending ? <Skeleton className="h-48 w-full" aria-label="Loading delivery preferences" /> : null}
      {read.isError ? <ErrorState error={read.error} onRetry={() => read.refetch()} /> : null}
      {read.data ? (
        <form onSubmit={submit} className="grid gap-3">
          <div role="region" aria-label="Delivery preferences by kind" tabIndex={0} className="overflow-x-auto rounded-lg border bg-surface outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50">
            <table className="w-full border-collapse text-sm">
              <thead>
                <tr className="border-b text-left text-xs text-muted-foreground">
                  <th scope="col" className="px-3 py-2 font-medium">Kind</th>
                  {CHANNELS.map(([channel, label]) => <th key={channel} scope="col" className="px-3 py-2 font-medium">{label}</th>)}
                </tr>
              </thead>
              <tbody>
                {KINDS.map(([kind, label]) => (
                  <tr key={kind} className="h-row border-b last:border-0">
                    <th scope="row" className="px-3 py-1.5 text-left font-normal">{label}</th>
                    {CHANNELS.map(([channel, channelLabel]) => (
                      <td key={channel} className="px-3 py-1.5">
                        <Checkbox
                          aria-label={`${channelLabel} for ${label}`}
                          checked={enabled(channel, kind)}
                          disabled={save.isPending}
                          onCheckedChange={(value) => toggle(channel, kind, value === true)}
                        />
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {save.isError ? <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm" data-testid="form-error">{`Preferences could not be saved. ${mutationErrorText(save.error)}`}</p> : null}
          <div><Button type="submit" disabled={save.isPending} aria-busy={save.isPending || undefined}>{save.isPending ? 'Saving…' : 'Save preferences'}</Button></div>
        </form>
      ) : null}
    </Section>
  );
}
