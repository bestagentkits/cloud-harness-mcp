import { useQuery } from '@tanstack/react-query';
import { BarChart3Icon } from 'lucide-react';
import { useId } from 'react';
import { AsyncStatus } from '@/components/feedback/async-status';
import { EmptyState } from '@/components/feedback/empty-state';
import { DataTable } from '@/components/ui/data-table';
import { NativeSelect } from '@/components/ui/select';
import { formatTime } from '../shared/format';
import { Section } from '../shared/section';
import { automationQueries } from './automations-api';
import {
  type AutomationMetrics, costText, countText, latencyText, METRICS_WINDOWS, type MetricsEntry, providerLabel, rateText
} from './automations-model';
import { AutomationsFrame } from './automations-shell';

import type { MetricsWindow } from './automations-search';

const windowLabel = (days: number) => (days === 1 ? 'Last 24 hours' : `Last ${days} days`);
export const outcomesText = (entry: MetricsEntry) =>
  `${countText(entry.completed)} completed · ${countText(entry.failed)} failed · ${countText(entry.cancelled + entry.expired)} cancelled or expired${entry.active ? ` · ${countText(entry.active)} active` : ''}`;

function MetricsTable<T extends MetricsEntry>({ title, nameHeader, caption, entries, rowKey, name, testId }: {
  title: string; nameHeader: string; caption: string; entries: T[]; rowKey: (entry: T) => string; name: (entry: T) => React.ReactNode; testId: string;
}) {
  return (
    <Section title={title} testId={testId}>
      <DataTable<T>
        caption={caption}
        rows={entries}
        rowKey={rowKey}
        columns={[
          { id: 'name', header: nameHeader, cell: name },
          { id: 'runs', header: 'Runs', cell: (entry) => <span className="font-mono">{countText(entry.workflows)}</span> },
          { id: 'outcomes', header: 'Outcomes', cell: (entry) => outcomesText(entry) },
          { id: 'rate', header: 'Success rate', cell: (entry) => <span className="font-mono">{rateText(entry.successRate)}</span> },
          { id: 'cost', header: 'Cost', cell: (entry) => <span className="font-mono">{costText(entry.costMicros)}</span> },
          { id: 'tokens', header: 'Tokens', cell: (entry) => <span className="font-mono whitespace-nowrap">{countText(entry.inputTokens)} in · {countText(entry.outputTokens)} out</span> },
          { id: 'latency', header: 'Latency', cell: (entry) => <span className="font-mono whitespace-nowrap">p50 {latencyText(entry.latencyP50Ms)} · p95 {latencyText(entry.latencyP95Ms)}</span> }
        ]}
      />
    </Section>
  );
}

/**
 * Outcomes, cost and latency of runs created in the chosen window, per provider and per rule.
 * Disabled, denied and unreachable own the page; any other read failure stays in place with
 * Retry, keeping the window picker usable.
 */
export function AutomationMetricsPage({ windowDays, onWindowDays }: { windowDays: MetricsWindow; onWindowDays: (next: MetricsWindow) => void }) {
  const metrics = useQuery({ ...automationQueries.metrics(windowDays), select: (body) => body.data });
  const selectId = useId();
  return (
    <AutomationsFrame section="metrics" reads={[metrics]} testId="automation-metrics">
      <Section
        title="Metrics"
        description={`Runs created${metrics.data?.since ? ` since ${formatTime(metrics.data.since)}` : ' in the window'}. Success rate counts completed runs among finished ones; latency is the time from a run's creation to its end, for completed runs only.`}
        actions={(
          <div className="flex items-center gap-2">
            <label htmlFor={selectId} className="text-xs text-muted-foreground">Window</label>
            <NativeSelect id={selectId} className="w-auto" value={String(windowDays)}
              onChange={(event) => onWindowDays(Number(event.target.value) as MetricsWindow)}>
              {METRICS_WINDOWS.map((days) => <option key={days} value={days}>{windowLabel(days)}</option>)}
            </NativeSelect>
          </div>
        )}
      >
        <AsyncStatus query={metrics} label="automation metrics">
          {(data: AutomationMetrics) => (data.providers?.length
            ? (
              <div className="grid gap-(--stack-gap)">
                <MetricsTable title="By provider" nameHeader="Provider" caption={`${data.providers.length} providers`} entries={data.providers}
                  rowKey={(entry) => entry.provider} name={(entry) => providerLabel(entry.provider)} testId="automation-metrics-providers" />
                <MetricsTable title="By rule" nameHeader="Rule" caption={`${data.rules?.length ?? 0} rules, busiest first`} entries={data.rules ?? []}
                  rowKey={(entry) => entry.ruleId}
                  name={(entry) => (
                    <span className="grid">{entry.name}<small className="text-xs text-muted-foreground">{providerLabel(entry.provider)}{entry.deleted ? ' · deleted' : ''}</small></span>
                  )}
                  testId="automation-metrics-rules" />
              </div>
            )
            : <EmptyState icon={BarChart3Icon} title="No runs in this window." description="Metrics appear once a delivery matches an enabled rule and starts a run." />)}
        </AsyncStatus>
      </Section>
    </AutomationsFrame>
  );
}
