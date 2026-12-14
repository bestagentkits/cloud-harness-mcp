import { useQuery, useQueryClient } from '@tanstack/react-query';
import { InboxIcon } from 'lucide-react';
import { useState } from 'react';
import { FilterBar, SelectFilter } from '@/components/data/filter-bar';
import { AsyncStatus } from '@/components/feedback/async-status';
import { EmptyState } from '@/components/feedback/empty-state';
import { ActionButton, Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { DataTable } from '@/components/ui/data-table';
import { toast } from '@/components/ui/toast-store';
import { bffPrefix } from '@/lib/bff-mutation';
import { formatTime } from '../shared/format';
import { reportActionError } from '../shared/report-error';
import { Section } from '../shared/section';
import { StatusBadge } from '../shared/status-badge';
import { AUTOMATION_READS, automationQueries, automationsApi } from './automations-api';
import {
  type AutomationDelivery, countText, DELIVERY_STATES, type DeliveryState, deliveryStateLabel, resourceText
} from './automations-model';
import { AutomationsFrame } from './automations-shell';

export type DeliveriesSearch = { connectionId?: string | undefined; state?: DeliveryState | undefined };

/** The filter calls a quarantined delivery a dead letter, as the classic page did. */
const deliveryFilterLabel = (state: DeliveryState) => (state === 'QUARANTINED' ? 'Quarantined (dead letter)' : deliveryStateLabel(state)[0]);

/** What a replay answer says, in one sentence: how many runs it started, or why none did. */
export function replayAnnouncement(answer: { outcome?: string | undefined; workflowIds?: readonly string[] | undefined }): string {
  const count = answer.workflowIds?.length ?? 0;
  return count ? `Delivery replayed. ${count} run${count === 1 ? '' : 's'} started.` : `Delivery replayed. No run started (${answer.outcome ?? 'no match'}).`;
}

/**
 * Signed inbound webhooks, newest first, filtered by connection and state through search params.
 * Replay sends the state the row showed, so a delivery that changed since the list was read is
 * refused with a 409 and the list reloads. The connections read only names the connection column
 * and the connection filter, so it is not passed to the frame: if only that read fails, the
 * deliveries still show, with the connection id in place of its name.
 */
export function AutomationDeliveriesPage({ search, onSearch }: { search: DeliveriesSearch; onSearch: (next: DeliveriesSearch) => void }) {
  const queryClient = useQueryClient();
  const deliveries = useQuery({ ...automationQueries.deliveries(search), select: (body) => body.data.deliveries ?? [] });
  const connections = useQuery({ ...automationQueries.connections(), select: (body) => body.data.connections ?? [] });
  const [replaying, setReplaying] = useState<AutomationDelivery | undefined>();
  const connectionNames = new Map((connections.data ?? []).map((connection) => [connection.id, connection.name]));
  const filtered = Boolean(search.connectionId || search.state);
  const refresh = () => queryClient.invalidateQueries({ queryKey: bffPrefix(AUTOMATION_READS.deliveries) });
  const empty = search.state ? 'No deliveries in this state.' : 'No deliveries received yet.';
  return (
    <AutomationsFrame section="deliveries" reads={[deliveries]} testId="automation-deliveries">
      <Section
        title="Recent deliveries"
        description="Signed inbound webhooks, newest first. Deliveries are kept for 30 days. Quarantined deliveries verified but could not be read. Replay matches a stored event against the rules as they are now; a rule that already ran for that delivery is skipped."
        actions={<ActionButton size="sm" variant="outline" pendingLabel="Refreshing…" onAction={() => deliveries.refetch()}>Refresh</ActionButton>}
      >
        <FilterBar label="Filter deliveries" active={filtered} onClear={() => onSearch({})}>
          <SelectFilter label="Connection" allLabel="All connections" value={search.connectionId} onChange={(connectionId) => onSearch({ ...search, connectionId })}
            options={(connections.data ?? []).map((connection) => ({ value: connection.id, label: connection.name }))} />
          <SelectFilter label="State" allLabel="All states" value={search.state} onChange={(state) => onSearch({ ...search, state })}
            options={DELIVERY_STATES.map((state) => ({ value: state, label: deliveryFilterLabel(state) }))} />
        </FilterBar>
        {connections.isError ? <p className="text-xs text-muted-foreground" data-testid="automation-connection-names-unavailable">Connection names could not be loaded, so deliveries show the connection ID.</p> : null}
        <AsyncStatus query={deliveries} label="automation deliveries">
          {(list) => (
            <DataTable<AutomationDelivery>
              caption={`${list.length} deliveries`}
              rows={list}
              rowKey={(delivery) => delivery.id}
              empty={<EmptyState icon={InboxIcon} title={empty} description="Deliveries appear once a provider posts to a connection's webhook URL with a valid signature." />}
              columns={[
                { id: 'received', header: 'Received', cell: (delivery) => <span className="whitespace-nowrap">{formatTime(delivery.receivedAt)}</span> },
                { id: 'connection', header: 'Connection', cell: (delivery) => connectionNames.get(delivery.connectionId) ?? <span className="font-mono text-xs">{delivery.connectionId}</span> },
                {
                  id: 'event', header: 'Event', cell: (delivery) => (
                    <span className="grid font-mono text-xs">{delivery.providerEvent}{delivery.eventType ? <small className="text-muted-foreground">{delivery.eventType}</small> : null}</span>
                  )
                },
                { id: 'resource', header: 'Resource', cell: (delivery) => (delivery.repository || delivery.resourceRef ? <span className="font-mono text-xs break-all">{resourceText(delivery)}</span> : '—') },
                { id: 'label', header: 'Label', cell: (delivery) => <span className="font-mono text-xs break-all">{delivery.label ?? '—'}</span> },
                {
                  id: 'state', header: 'State', cell: (delivery) => {
                    const [label, tone] = deliveryStateLabel(delivery.state);
                    return <StatusBadge tone={tone}>{label}</StatusBadge>;
                  }
                },
                { id: 'outcome', header: 'Outcome', cell: (delivery) => <span className="font-mono text-xs break-all">{delivery.outcome ?? '—'}</span> },
                { id: 'runs', header: 'Runs', cell: (delivery) => <span className="font-mono">{countText(delivery.workflowsCreated)}</span> },
                { id: 'delivery', header: 'Delivery ID', cell: (delivery) => <span className="font-mono text-xs break-all">{delivery.providerDeliveryId}</span> },
                {
                  id: 'actions', header: 'Actions', cell: (delivery) => (delivery.replayable
                    ? <Button size="sm" variant="outline" onClick={() => setReplaying(delivery)} aria-label={`Replay delivery ${delivery.providerDeliveryId}`}>Replay</Button>
                    : null)
                }
              ]}
            />
          )}
        </AsyncStatus>
      </Section>
      <ConfirmDialog
        open={replaying !== undefined}
        onOpenChange={(open) => { if (!open) setReplaying(undefined); }}
        title="Replay this delivery?"
        description="Its stored event is matched against the enabled rules as they are now, and any match starts a run. Rules that already ran for this delivery, rules in cooldown and resources with an active run are skipped."
        target={replaying?.providerDeliveryId ?? ''}
        confirmLabel="Replay delivery"
        pendingLabel="Replaying…"
        onConfirm={async () => {
          if (!replaying) return;
          const answer = await automationsApi.replayDelivery(replaying);
          toast({ title: replayAnnouncement(answer), variant: 'success' });
          await Promise.all([refresh(), queryClient.invalidateQueries({ queryKey: bffPrefix(AUTOMATION_READS.workflows) })]);
        }}
        onError={(error) => { void refresh(); reportActionError('The delivery could not be replayed', error); }}
      />
    </AutomationsFrame>
  );
}
