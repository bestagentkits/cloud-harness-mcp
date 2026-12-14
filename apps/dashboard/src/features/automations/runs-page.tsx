import { useQuery } from '@tanstack/react-query';
import { ZapIcon } from 'lucide-react';
import { FilterBar, SelectFilter } from '@/components/data/filter-bar';
import { AsyncStatus } from '@/components/feedback/async-status';
import { EmptyState } from '@/components/feedback/empty-state';
import { ActionButton } from '@/components/ui/button';
import { DataTable } from '@/components/ui/data-table';
import { formatTime } from '../shared/format';
import { Section } from '../shared/section';
import { StatusBadge } from '../shared/status-badge';
import { ResourceLink, RunLink, WorkspaceLinks } from './automation-links';
import { automationQueries } from './automations-api';
import {
  type AutomationWorkflow, PUBLISH_STATES, type PublishState, publishStateLabel, usageText, WORKFLOW_STATES, type WorkflowState, workflowStateLabel
} from './automations-model';
import { AutomationsFrame } from './automations-shell';

export type RunsSearch = { state?: WorkflowState | undefined; ruleId?: string | undefined; publishState?: PublishState | undefined };

export function WorkflowStateBadge({ state }: { state: string }) {
  const [label, tone] = workflowStateLabel(state);
  return <StatusBadge tone={tone}>{label}</StatusBadge>;
}

export function PublishStateBadge({ state }: { state: string }) {
  const [label, tone] = publishStateLabel(state);
  return <StatusBadge tone={tone}>{label}</StatusBadge>;
}

/**
 * Runs, newest first, filtered by state, rule and publish state through search params, so a
 * triage view ("Failed", "Publish failed") is a link. The rules read only names the rule column
 * and the rule filter, so it is not passed to the frame: if only that read fails, the runs still
 * show, with the rule id in place of its name.
 */
export function AutomationRunsPage({ search, onSearch }: { search: RunsSearch; onSearch: (next: RunsSearch) => void }) {
  const runs = useQuery({ ...automationQueries.workflows(search), select: (body) => body.data.workflows ?? [] });
  const rules = useQuery({ ...automationQueries.rules(), select: (body) => body.data.rules ?? [] });
  const ruleNames = new Map((rules.data ?? []).map((rule) => [rule.id, rule.name]));
  const filtered = Boolean(search.state || search.ruleId || search.publishState);
  return (
    <AutomationsFrame section="runs" reads={[runs]} testId="automation-runs">
      <Section
        title="Runs"
        description="Each run opens one workspace and runs one agent for a delivery that matched a rule. Filter by Failed or Publish failed to triage runs that need attention."
        actions={<ActionButton size="sm" variant="outline" pendingLabel="Refreshing…" onAction={() => runs.refetch()}>Refresh</ActionButton>}
      >
        <FilterBar label="Filter runs" active={filtered} onClear={() => onSearch({})}>
          <SelectFilter label="State" allLabel="All states" value={search.state} onChange={(state) => onSearch({ ...search, state })}
            options={WORKFLOW_STATES.map((state) => ({ value: state, label: workflowStateLabel(state)[0] }))} />
          <SelectFilter label="Rule" allLabel="All rules" value={search.ruleId} onChange={(ruleId) => onSearch({ ...search, ruleId })}
            options={(rules.data ?? []).map((rule) => ({ value: rule.id, label: rule.name }))} />
          <SelectFilter label="Publish" allLabel="Any publish state" value={search.publishState} onChange={(publishState) => onSearch({ ...search, publishState })}
            options={PUBLISH_STATES.map((state) => ({ value: state, label: publishStateLabel(state)[0] }))} />
        </FilterBar>
        {rules.isError ? <p className="text-xs text-muted-foreground" data-testid="automation-rule-names-unavailable">Rule names could not be loaded, so runs show the rule ID.</p> : null}
        <AsyncStatus query={runs} label="automation runs">
          {(list) => (
            <DataTable<AutomationWorkflow>
              caption={`${list.length} automation runs`}
              rows={list}
              rowKey={(run) => run.id}
              empty={<EmptyState icon={ZapIcon} title={filtered ? 'No runs match these filters.' : 'No automation runs yet.'} description="A run starts when a delivery matches an enabled rule." />}
              columns={[
                { id: 'run', header: 'Run', cell: (run) => <RunLink id={run.id} /> },
                {
                  id: 'state', header: 'State', cell: (run) => (
                    <span className="grid justify-items-start gap-0.5"><WorkflowStateBadge state={run.state} />{run.agentStatus ? <small className="font-mono text-xs text-muted-foreground">{run.agentStatus}</small> : null}</span>
                  )
                },
                { id: 'resource', header: 'Resource', cell: (run) => <ResourceLink workflow={run} /> },
                { id: 'label', header: 'Label', cell: (run) => <span className="font-mono text-xs break-all">{run.label}</span> },
                { id: 'rule', header: 'Rule', cell: (run) => ruleNames.get(run.ruleId) ?? <span className="font-mono text-xs">{run.ruleId}</span> },
                { id: 'workspace', header: 'Workspace / agent', cell: (run) => <WorkspaceLinks workflow={run} /> },
                { id: 'error', header: 'Error', cell: (run) => <span className="font-mono text-xs break-all">{run.errorCode ?? '—'}</span> },
                { id: 'publish', header: 'Publish', cell: (run) => <PublishStateBadge state={run.publishState} /> },
                { id: 'usage', header: 'Usage', cell: (run) => <span className="whitespace-nowrap">{usageText(run.usage)}</span> },
                {
                  id: 'created', header: 'Created', cell: (run) => (
                    <span className="grid whitespace-nowrap">{formatTime(run.createdAt)}<small className="text-xs text-muted-foreground">Updated {formatTime(run.updatedAt)}</small></span>
                  )
                }
              ]}
            />
          )}
        </AsyncStatus>
      </Section>
    </AutomationsFrame>
  );
}
