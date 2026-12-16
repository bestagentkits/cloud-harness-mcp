import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { ListChecksIcon } from 'lucide-react';
import { lazy, Suspense, useRef, useState } from 'react';
import { AsyncStatus } from '@/components/feedback/async-status';
import { EmptyState } from '@/components/feedback/empty-state';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { DataTable } from '@/components/ui/data-table';
import { toast } from '@/components/ui/toast-store';
import { bffPrefix } from '@/lib/bff-mutation';
import { useOpenedOnce } from '@/lib/use-opened-once';
import { modelsApi } from '../models/models-api';
import { Callout } from '../shared/callout';
import { formatTime } from '../shared/format';
import { reportActionError } from '../shared/report-error';
import { Section } from '../shared/section';
import { StatusBadge } from '../shared/status-badge';
import { AUTOMATION_READS, automationQueries, automationsApi } from './automations-api';
import { type AutomationRule, matchSummary } from './automations-model';
import { AutomationsFrame } from './automations-shell';
import type { ModelProfileOption } from './rule-dialog';

// The forms load on first open, not with the list.
const RuleDialog = lazy(() => import('./rule-dialog').then((module) => ({ default: module.RuleDialog })));
const RulePreviewDialog = lazy(() => import('./rule-preview-dialog').then((module) => ({ default: module.RulePreviewDialog })));

type DialogState = { open: boolean; rule?: AutomationRule | undefined; nonce: number };

/**
 * Rules: create, edit (including the coding block), enable or disable, test and delete. Every
 * write sends the generation shown in the row; a 409 refetches the list so the next attempt
 * starts from the current rule. New rules start disabled.
 */
export function AutomationRulesPage() {
  const queryClient = useQueryClient();
  const rules = useQuery({ ...automationQueries.rules(), select: (body) => body.data.rules ?? [] });
  const connections = useQuery({ ...automationQueries.connections(), select: (body) => body.data.connections ?? [] });
  // Profiles only fill the picker: a failed profile read must not hide the rules.
  const profiles = useQuery({ queryKey: ['bff', '/agent-model-profiles', {}], queryFn: () => modelsApi.profiles() });
  const [dialog, setDialog] = useState<DialogState>({ open: false, nonce: 0 });
  const [preview, setPreview] = useState<DialogState>({ open: false, nonce: 0 });
  const [deleting, setDeleting] = useState<AutomationRule | undefined>();
  const [busy, setBusy] = useState<string | undefined>();
  const running = useRef(false);
  const dialogMounted = useOpenedOnce(dialog.open);
  const previewMounted = useOpenedOnce(preview.open);
  const connectionList = connections.data ?? [];
  const profileList: ModelProfileOption[] = (profiles.data ?? []) as ModelProfileOption[];
  const connectionNames = new Map(connectionList.map((connection) => [connection.id, connection.name]));
  const profileNames = new Map(profileList.map((profile) => [profile.id, profile.displayName ?? profile.id]));
  const refresh = () => queryClient.invalidateQueries({ queryKey: bffPrefix(AUTOMATION_READS.rules) });

  async function toggle(rule: AutomationRule) {
    if (running.current) return;
    running.current = true;
    setBusy(rule.id);
    try {
      await automationsApi.updateRule(rule.id, { expectedGeneration: rule.generation, enabled: !rule.enabled });
      toast({ title: rule.enabled ? 'Rule disabled.' : 'Rule enabled.', variant: 'success' });
    } catch (error) {
      reportActionError(rule.enabled ? 'The rule could not be disabled' : 'The rule could not be enabled', error);
    } finally {
      running.current = false;
      setBusy(undefined);
      void refresh();
    }
  }

  const newRule = <Button size="sm" aria-haspopup="dialog" disabled={connectionList.length === 0} onClick={() => setDialog((current) => ({ open: true, rule: undefined, nonce: current.nonce + 1 }))}>New rule</Button>;
  return (
    <AutomationsFrame section="rules" reads={[rules, connections]} testId="automation-rules">
      {connections.isSuccess && connectionList.length === 0 ? (
        <Callout title="Create a connection first.">
          Rules listen to a webhook connection (GitHub, Linear, Jira or a custom sender). <Link className="underline" to="/automations/connections">Open Connections</Link> to create one.
        </Callout>
      ) : null}
      {profiles.isSuccess && profileList.length === 0 ? (
        <Callout tone="warning" title="No model profiles are available.">Add one on <Link className="underline" to="/models">Models &amp; Budgets</Link> before saving a rule.</Callout>
      ) : null}
      <Section
        title="Rules"
        description="Rules match exactly on their connection's provider: a GitHub repository and label, a Linear team or Jira project label or state change, or a custom event name. New rules start disabled until you enable them."
        actions={newRule}
      >
        <AsyncStatus query={rules} label="automation rules">
          {(list) => (
            <DataTable<AutomationRule>
              caption={`${list.length} automation rules`}
              rows={list}
              rowKey={(rule) => rule.id}
              empty={<EmptyState icon={ListChecksIcon} title="No rules yet." description="A rule says which event starts an agent, and what that agent is told to do." />}
              columns={[
                { id: 'name', header: 'Name', cell: (rule) => <span className="grid"><span className="font-medium">{rule.name}</span><small className="font-mono text-xs break-all text-muted-foreground">{rule.id}</small></span> },
                { id: 'connection', header: 'Connection', cell: (rule) => connectionNames.get(rule.connectionId) ?? <span className="font-mono text-xs">{rule.connectionId}</span> },
                {
                  id: 'match', header: 'Match', cell: (rule) => {
                    const summary = matchSummary(rule);
                    return <span className="grid"><span className="font-mono text-xs break-all">{summary.primary}</span><small className="text-xs text-muted-foreground">{summary.secondary}</small></span>;
                  }
                },
                {
                  id: 'agent', header: 'Agent', cell: (rule) => (
                    <span className="grid">
                      <span>{profileNames.get(rule.action.profileId) ?? rule.action.profileId}</span>
                      <small className="text-xs text-muted-foreground">
                        {rule.action.publishComment ? 'Posts a comment' : 'No comment'} · {rule.action.coding ? 'Coding: opens a pull request' : `${rule.action.proxyOperations?.length ?? 0} operations`}
                      </small>
                    </span>
                  )
                },
                { id: 'status', header: 'Status', cell: (rule) => <StatusBadge tone={rule.enabled ? 'success' : 'neutral'}>{rule.enabled ? 'Enabled' : 'Disabled'}</StatusBadge> },
                { id: 'updated', header: 'Updated', cell: (rule) => <span className="whitespace-nowrap">{formatTime(rule.updatedAt)}</span> },
                {
                  id: 'actions', header: <span className="sr-only">Actions</span>, cell: (rule) => (
                    <span className="flex flex-wrap gap-1">
                      <Button size="sm" variant="ghost" aria-haspopup="dialog" aria-label={`Edit ${rule.name}`} onClick={() => setDialog((current) => ({ open: true, rule, nonce: current.nonce + 1 }))}>Edit</Button>
                      <Button size="sm" variant="ghost" disabled={busy === rule.id} aria-busy={busy === rule.id || undefined} aria-label={`${rule.enabled ? 'Disable' : 'Enable'} ${rule.name}`} onClick={() => { void toggle(rule); }}>
                        {rule.enabled ? 'Disable' : 'Enable'}
                      </Button>
                      <Button size="sm" variant="ghost" aria-haspopup="dialog" aria-label={`Test event for ${rule.name}`} onClick={() => setPreview((current) => ({ open: true, rule, nonce: current.nonce + 1 }))}>Test event</Button>
                      <Button size="sm" variant="ghost" className="text-destructive" aria-haspopup="dialog" aria-label={`Delete ${rule.name}`} onClick={() => setDeleting(rule)}>Delete</Button>
                    </span>
                  )
                }
              ]}
            />
          )}
        </AsyncStatus>
      </Section>
      {dialogMounted ? (
        <Suspense fallback={null}>
          <RuleDialog key={dialog.nonce} open={dialog.open} rule={dialog.rule} connections={connectionList} profiles={profileList} onOpenChange={(open) => setDialog((current) => ({ ...current, open }))} />
        </Suspense>
      ) : null}
      {previewMounted && preview.rule ? (
        <Suspense fallback={null}>
          <RulePreviewDialog key={preview.nonce} open={preview.open} rule={preview.rule} onOpenChange={(open) => setPreview((current) => ({ ...current, open }))} />
        </Suspense>
      ) : null}
      <ConfirmDialog
        open={deleting !== undefined}
        onOpenChange={(open) => { if (!open) setDeleting(undefined); }}
        title="Delete rule?"
        description="Deliveries stop matching this rule. Runs it already started keep their history until retention purges them."
        target={deleting?.name ?? ''}
        confirmLabel="Delete rule"
        pendingLabel="Deleting…"
        onConfirm={async () => {
          if (!deleting) return;
          await automationsApi.deleteRule(deleting);
          toast({ title: 'Rule deleted.', variant: 'success' });
          await refresh();
        }}
        onError={(error) => { reportActionError('The rule could not be deleted', error); void refresh(); }}
      />
    </AutomationsFrame>
  );
}
