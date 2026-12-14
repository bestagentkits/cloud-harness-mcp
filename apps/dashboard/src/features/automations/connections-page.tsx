import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { WebhookIcon } from 'lucide-react';
import { lazy, Suspense, useRef, useState } from 'react';
import { DetailList } from '@/components/data/detail-list';
import { AsyncStatus } from '@/components/feedback/async-status';
import { EmptyState } from '@/components/feedback/empty-state';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { CopyButton } from '@/components/ui/copy-button';
import { toast } from '@/components/ui/toast-store';
import { bffPrefix } from '@/lib/bff-mutation';
import { useOneTimeReveal } from '@/lib/one-time-reveal';
import { useOpenedOnce } from '@/lib/use-opened-once';
import { formatTime } from '../shared/format';
import { reportActionError } from '../shared/report-error';
import { Section } from '../shared/section';
import { StatusBadge } from '../shared/status-badge';
import { AUTOMATION_READS, automationQueries, automationsApi } from './automations-api';
import { type AutomationConnection, type ConnectionHealth, deliveryCountsText, links, providerLabel, webhookUrl } from './automations-model';
import { AutomationsFrame } from './automations-shell';
import type { SecretOutcome } from './connection-dialogs';
import { type SecretReveal, SecretRevealDialog } from './secret-reveal-dialog';

const ConnectionCreateDialog = lazy(() => import('./connection-dialogs').then((module) => ({ default: module.ConnectionCreateDialog })));
const RotateSecretDialog = lazy(() => import('./connection-dialogs').then((module) => ({ default: module.RotateSecretDialog })));
const CredentialsDialog = lazy(() => import('./connection-dialogs').then((module) => ({ default: module.CredentialsDialog })));

type Confirm = { kind: 'delete' | 'clear'; connection: AutomationConnection };

function outboundText(connection: AutomationConnection) {
  if (connection.provider === 'github') return 'Uses the GitHub App when one is installed';
  if (connection.provider === 'custom') return 'Not supported';
  return <StatusBadge tone={connection.outboundConfigured ? 'success' : 'neutral'}>{connection.outboundConfigured ? 'Configured' : 'Not configured'}</StatusBadge>;
}

function healthItems(health: ConnectionHealth | undefined, available: boolean) {
  if (!available) return [{ label: 'Health', value: 'Not available right now' }];
  if (!health) return [];
  return [
    { label: 'Last 24 hours', value: deliveryCountsText(health.last24h) },
    { label: 'Last 7 days', value: deliveryCountsText(health.last7d) },
    {
      label: 'Last quarantine', value: health.lastQuarantine
        ? <span className="grid"><span className="font-mono text-xs break-all">{health.lastQuarantine.reason ?? 'Unknown reason'}</span><small className="text-xs text-muted-foreground">{formatTime(health.lastQuarantine.at)}</small></span>
        : 'None'
    }
  ];
}

/**
 * Connections: one webhook endpoint per provider with its own signing secret. A new or rotated
 * generated secret is revealed once (component state only, cleared on dismiss, navigation,
 * `pagehide` and session end); a supplied Linear secret is never echoed. Toggle, rotate,
 * credential and delete writes send the generation shown on the card; a 409 refetches.
 */
export function AutomationConnectionsPage() {
  const queryClient = useQueryClient();
  const connections = useQuery({ ...automationQueries.connections(), select: (body) => body.data.connections ?? [] });
  // Health only annotates the cards: a failed health read must not hide the connections.
  const health = useQuery({ ...automationQueries.health(), select: (body) => body.data.health ?? [] });
  const reveal = useOneTimeReveal<SecretReveal>();
  const [createOpen, setCreateOpen] = useState(false);
  const [rotating, setRotating] = useState<AutomationConnection | undefined>();
  const [editingCredentials, setEditingCredentials] = useState<AutomationConnection | undefined>();
  const [confirm, setConfirm] = useState<Confirm | undefined>();
  const [busy, setBusy] = useState<string | undefined>();
  const running = useRef(false);
  const createMounted = useOpenedOnce(createOpen);
  const rotateMounted = useOpenedOnce(rotating !== undefined);
  const credentialsMounted = useOpenedOnce(editingCredentials !== undefined);
  const origin = window.location.origin;
  const healthById = new Map((health.data ?? []).map((entry) => [entry.connectionId, entry]));
  const refresh = () => Promise.all([AUTOMATION_READS.connections, AUTOMATION_READS.health].map((path) => queryClient.invalidateQueries({ queryKey: bffPrefix(path) })));

  function revealed(outcome: SecretOutcome, rotated: boolean) {
    if (outcome.secret) {
      reveal.reveal({ connection: outcome.connection, secret: outcome.secret, rotated });
      toast({ title: rotated ? 'Signing secret rotated. Copy the new secret now; it is shown once.' : 'Connection created. Copy the signing secret now; it is shown once.', variant: 'success' });
    } else {
      toast({ title: rotated ? 'Signing secret replaced with the one Linear issued. It is not shown again.' : 'Connection created with the signing secret Linear issued. It is not shown again.', variant: 'success' });
    }
  }

  async function toggle(connection: AutomationConnection) {
    if (running.current) return;
    running.current = true;
    setBusy(connection.id);
    try {
      await automationsApi.updateConnection(connection, { enabled: !connection.enabled });
      toast({ title: connection.enabled ? 'Connection disabled. Its deliveries are refused until it is enabled again.' : 'Connection enabled.', variant: 'success' });
    } catch (error) {
      reportActionError(connection.enabled ? 'The connection could not be disabled' : 'The connection could not be enabled', error);
    } finally {
      running.current = false;
      setBusy(undefined);
      void refresh();
    }
  }

  const card = (connection: AutomationConnection) => {
    const url = webhookUrl(origin, connection.webhookPath);
    const credentialed = connection.provider === 'linear' || connection.provider === 'jira';
    const entry = healthById.get(connection.id);
    const connectionId = links.connection(connection.id);
    return (
      <li key={connection.id} className="grid gap-3 rounded-lg border bg-surface p-4" data-testid="automation-connection">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="grid gap-1">
            <h3 className="font-semibold">{connection.name}</h3>
            <p className="flex flex-wrap items-center gap-2 text-sm">
              <StatusBadge tone={connection.enabled ? 'success' : 'neutral'}>{connection.enabled ? 'Enabled' : 'Disabled'}</StatusBadge>
              <span>{providerLabel(connection.provider)}</span>
            </p>
          </div>
          <div className="flex flex-wrap gap-1">
            <Button size="sm" variant="outline" disabled={busy === connection.id} aria-busy={busy === connection.id || undefined} aria-label={`${connection.enabled ? 'Disable' : 'Enable'} ${connection.name}`} onClick={() => { void toggle(connection); }}>
              {connection.enabled ? 'Disable' : 'Enable'}
            </Button>
            {connectionId ? (
              <Button asChild size="sm" variant="outline">
                <Link to="/automations/deliveries" search={{ connectionId }} aria-label={`Deliveries of ${connection.name}`}>Deliveries</Link>
              </Button>
            ) : null}
            <Button size="sm" variant="outline" aria-haspopup="dialog" aria-label={`Rotate secret of ${connection.name}`} onClick={() => setRotating(connection)}>Rotate secret</Button>
            {credentialed ? <Button size="sm" variant="outline" aria-haspopup="dialog" aria-label={`Outbound credentials of ${connection.name}`} onClick={() => setEditingCredentials(connection)}>Outbound credentials</Button> : null}
            {credentialed && connection.outboundConfigured ? (
              <Button size="sm" variant="ghost" className="text-destructive" aria-haspopup="dialog" aria-label={`Clear credentials of ${connection.name}`} onClick={() => setConfirm({ kind: 'clear', connection })}>Clear credentials</Button>
            ) : null}
            <Button size="sm" variant="ghost" className="text-destructive" aria-haspopup="dialog" aria-label={`Delete ${connection.name}`} onClick={() => setConfirm({ kind: 'delete', connection })}>Delete</Button>
          </div>
        </div>
        <DetailList items={[
          { label: 'Provider', value: connection.provider, mono: true },
          { label: 'Webhook URL', value: <span className="flex flex-wrap items-center gap-2"><code className="font-mono text-xs break-all">{url}</code><CopyButton value={url} label="Copy URL" /></span> },
          { label: 'Webhook path', value: connection.webhookPath, mono: true },
          ...(connection.config?.baseUrl ? [{ label: 'Jira site', value: connection.config.baseUrl, mono: true }] : []),
          { label: 'Signing secret', value: connection.secretSource === 'supplied' ? 'Issued by Linear' : 'Generated by Cloud Harness' },
          { label: 'Post back', value: outboundText(connection) },
          { label: 'Connection ID', value: connection.id, mono: true },
          { label: 'Secret rotated', value: formatTime(connection.secretRotatedAt) },
          { label: 'Last delivery', value: formatTime(entry?.lastDeliveryAt ?? connection.lastDeliveryAt) },
          ...healthItems(entry, !health.isError),
          { label: 'Created', value: formatTime(connection.createdAt) }
        ]} />
      </li>
    );
  };

  return (
    <AutomationsFrame section="connections" reads={[connections]} testId="automation-connections">
      <Section
        title="Connections"
        description="Each connection is one webhook endpoint for one provider, with its own signing secret. Deliveries with a bad signature are refused and not recorded."
        actions={<Button size="sm" aria-haspopup="dialog" onClick={() => setCreateOpen(true)}>New connection</Button>}
      >
        <AsyncStatus query={connections} label="automation connections">
          {(list) => list.length
            ? <ul className="grid gap-3">{list.map(card)}</ul>
            : <EmptyState icon={WebhookIcon} title="No connections yet." description="Create a webhook connection to get a payload URL and a signing secret for GitHub, Linear, Jira or your own sender." />}
        </AsyncStatus>
      </Section>
      {createMounted ? <Suspense fallback={null}><ConnectionCreateDialog open={createOpen} onOpenChange={setCreateOpen} onCreated={(outcome) => revealed(outcome, false)} /></Suspense> : null}
      {rotateMounted ? <Suspense fallback={null}><RotateSecretDialog key={rotating?.id ?? 'none'} connection={rotating} onOpenChange={(open) => { if (!open) setRotating(undefined); }} onRotated={(outcome) => revealed(outcome, true)} /></Suspense> : null}
      {credentialsMounted ? <Suspense fallback={null}><CredentialsDialog key={editingCredentials?.id ?? 'none'} connection={editingCredentials} onOpenChange={(open) => { if (!open) setEditingCredentials(undefined); }} /></Suspense> : null}
      <SecretRevealDialog reveal={reveal.value} origin={origin} onDismiss={() => { reveal.clear(); toast({ title: 'Signing secret cleared from the page.' }); }} />
      <ConfirmDialog
        open={confirm !== undefined}
        onOpenChange={(open) => { if (!open) setConfirm(undefined); }}
        title={confirm?.kind === 'clear' ? 'Clear outbound credentials?' : 'Delete connection?'}
        description={confirm?.kind === 'clear'
          ? 'The stored credential is removed. Runs keep completing but stop posting their answer back until a new credential is saved.'
          : 'Its webhook URL stops accepting deliveries and its rules stop matching. This cannot be undone.'}
        target={confirm?.connection.name ?? ''}
        confirmLabel={confirm?.kind === 'clear' ? 'Clear credentials' : 'Delete connection'}
        pendingLabel={confirm?.kind === 'clear' ? 'Clearing…' : 'Deleting…'}
        onConfirm={async () => {
          if (!confirm) return;
          if (confirm.kind === 'clear') {
            await automationsApi.updateConnection(confirm.connection, { clearOutbound: true });
            toast({ title: 'Outbound credentials cleared.', variant: 'success' });
          } else {
            await automationsApi.deleteConnection(confirm.connection);
            toast({ title: 'Connection deleted.', variant: 'success' });
          }
          await refresh();
        }}
        onError={(error) => {
          reportActionError(confirm?.kind === 'clear' ? 'The credentials could not be cleared' : 'The connection could not be deleted', error);
          void refresh();
        }}
      />
    </AutomationsFrame>
  );
}
