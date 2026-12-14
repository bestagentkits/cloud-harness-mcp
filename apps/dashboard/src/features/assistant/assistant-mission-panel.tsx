import { useQuery } from '@tanstack/react-query';
import { StatusBadge } from '@/components/data/status-badge';
import { Button } from '@/components/ui/button';
import { type AgentMission, budgetUtilization, costOf, isLiveAgent, percentLabel, usageOf } from '@/features/agents/agent-model';
import { agentDetailQuery } from '@/features/agents/agent-queries';
import { BudgetMeter } from '@/features/agents/budget-meter';
import { formatDateTime, formatNumber } from '@/lib/format';
import { POLL_INTERVALS } from '@/lib/query-client';
import { trackMission, useTrackedMission } from './assistant-mission';

/** The region's accessible name. */
export const ASSISTANT_MISSION_LABEL = 'Assistant: mission';

/** The SPA prefix (`DASHBOARD_BASEPATH`), repeated so this pane does not import the route tree. */
const BASEPATH = '/dashboard';

/** Where the agent page of a mission root lives; ids are pattern-checked before they are tracked. */
export function missionAgentHref(agentId: string, workspaceId: string): string {
  return `${BASEPATH}/agents/${encodeURIComponent(agentId)}?workspaceId=${encodeURIComponent(workspaceId)}`;
}

/**
 * The mission the owner started from the assistant, shown under the chat: the root's state, members,
 * active helpers, deadline and the shared budget pool. While the pane is open and the root is live,
 * the existing agent read is polled at the live interval; once it ends, polling stops. The panel only
 * shows status: held actions surface as approval cards, and verification stays on the agent page.
 * Nothing is tracked or rendered until a mission start was confirmed and accepted.
 */
export function AssistantMission({ active }: { active: boolean }) {
  const tracked = useTrackedMission();
  const query = useQuery({
    ...agentDetailQuery(tracked?.agentId ?? '', tracked?.workspaceId),
    enabled: Boolean(tracked),
    retry: false,
    refetchInterval: (current) => (active && isLiveAgent(current.state.data?.data?.status) ? POLL_INTERVALS.live : false),
    refetchIntervalInBackground: false
  });
  if (!tracked) return null;
  const agent = query.data?.data;
  const mission = agent?.mission;
  return (
    <section aria-label={ASSISTANT_MISSION_LABEL} className="shrink-0 border-t px-3 py-2" data-testid="assistant-mission">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-xs font-medium text-muted-foreground">Mission</h2>
        <Button size="sm" variant="ghost" className="h-7" onClick={() => trackMission(undefined)}>Dismiss</Button>
      </div>
      {query.isError && !agent ? (
        <p className="text-sm" data-testid="assistant-mission-unavailable">The mission status could not be loaded. It keeps running; open its agent page to check.</p>
      ) : agent ? (
        <div className="grid gap-2 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <StatusBadge status={agent.status} />
            {mission?.state ? <StatusBadge status={mission.state} /> : null}
            {active && isLiveAgent(agent.status) ? <span className="text-xs text-muted-foreground">Updating</span> : null}
          </div>
          {mission ? <MissionFacts mission={mission} /> : <p className="text-muted-foreground">No mission is reported for this agent.</p>}
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">Loading mission status…</p>
      )}
      <a className="mt-1 inline-block text-sm font-medium underline underline-offset-2" href={missionAgentHref(tracked.agentId, tracked.workspaceId)}>Open the mission agent</a>
    </section>
  );
}

function MissionFacts({ mission }: { mission: AgentMission }) {
  const budget = mission.budget ?? {};
  const remaining = mission.remaining ?? {};
  const committed = typeof budget.maxCostMicros === 'number' && typeof remaining.costMicros === 'number' ? budget.maxCostMicros - remaining.costMicros : undefined;
  const utilization = budgetUtilization(committed, budget.maxCostMicros);
  return (
    <div className="grid gap-1" data-testid="assistant-mission-facts">
      <p>{`Members: ${formatNumber(mission.members)} (${formatNumber(mission.activeChildren)} active of ${formatNumber(budget.maxConcurrentChildren)} allowed)`}</p>
      <p>{`Deadline: ${mission.deadlineAt ? formatDateTime(mission.deadlineAt) : 'Not reported'}`}</p>
      <p>{`Pool cost committed: ${usageOf(committed, budget.maxCostMicros, costOf)} (${percentLabel(utilization)})`}</p>
      <BudgetMeter utilization={utilization} label="Mission cost committed against the pool" />
    </div>
  );
}
