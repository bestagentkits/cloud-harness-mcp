import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { ShieldCheckIcon } from 'lucide-react';
import { useId, useState } from 'react';
import { DetailList } from '@/components/data/detail-list';
import { Section } from '@/components/data/section';
import { StatusBadge } from '@/components/data/status-badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';
import { apiClient } from '@/lib/api-client';
import { bffPath } from '@/lib/bff-query';
import { useBffMutation } from '@/lib/bff-mutation';
import { formatDateTime, formatDuration, formatNumber } from '@/lib/format';
import { useIdempotencyKey } from '@/lib/idempotency';
import { POLL_INTERVALS } from '@/lib/query-client';
import {
  type Agent, type AgentMission, type AgentResult, type AgentSupervisionAdvice, type AgentVerification, budgetUtilization, canVerifyMission, costOf,
  isLiveAgent, percentLabel, usageOf, verificationCodeLabel
} from './agent-model';
import { agentResultQuery } from './agent-queries';
import { BudgetMeter } from './budget-meter';

/**
 * The mission an agent belongs to: the shared budget pool, the agent's worktree and
 * stuck-loop supervision, and, on the mission root, the runner's verdict with its
 * verification evidence and the Verify action. The verdict is read from the runner; a UI
 * affordance never makes a mission VERIFIED, only a passing runner-side verification does.
 */
export function AgentMissionSection({ agent, workspaceId, invalidate }: { agent: Agent; workspaceId: string | undefined; invalidate: () => Promise<unknown> }) {
  const mission = agent.mission;
  const isRoot = Boolean(mission && mission.rootAgentId === agent.agentId);
  // A verification runs in the background on the runner, so its verdict is polled while it is RUNNING.
  const result = useQuery({
    ...agentResultQuery(agent.agentId, workspaceId),
    enabled: Boolean(mission) && !isLiveAgent(agent.status),
    refetchInterval: (query) => (query.state.data?.data?.verification?.state === 'RUNNING' ? POLL_INTERVALS.live : false),
    refetchIntervalInBackground: false
  });
  if (!mission && !agent.worktree && !agent.supervision) return null;
  const verdict = result.data?.data;
  return (
    <Section
      title="Mission"
      id="agent-mission"
      description="The shared budget every agent of this mission reserves from, and the runner-side verification of its Definition of Done."
      actions={isRoot && verdict?.outcome ? <StatusBadge status={verdict.outcome} label={`Outcome: ${verdict.outcome.replaceAll('_', ' ').toLowerCase()}`} /> : undefined}
    >
      {mission ? <MissionPool mission={mission} isRoot={isRoot} /> : null}
      <AgentPlacement agent={agent} />
      {isRoot ? <MissionVerdict result={verdict} pending={result.isPending && result.fetchStatus !== 'idle'} failed={result.isError} /> : null}
      {canVerifyMission(agent, verdict)
        ? <MissionVerifyControl agentId={agent.agentId} workspaceId={workspaceId} remediateSuggested={verdict?.nextAction === 'REMEDIATE'} invalidate={invalidate} />
        : null}
    </Section>
  );
}

function MissionPool({ mission, isRoot }: { mission: AgentMission; isRoot: boolean }) {
  const budget = mission.budget ?? {};
  const remaining = mission.remaining ?? {};
  const used = (key: 'costMicros' | 'inputTokens' | 'outputTokens', max: number | undefined) =>
    typeof max === 'number' && typeof remaining[key] === 'number' ? max - (remaining[key] as number) : undefined;
  const rows = [
    { label: 'Pool cost committed', used: used('costMicros', budget.maxCostMicros), max: budget.maxCostMicros, format: costOf },
    { label: 'Pool input tokens committed', used: used('inputTokens', budget.maxInputTokens), max: budget.maxInputTokens, format: formatNumber },
    { label: 'Pool output tokens committed', used: used('outputTokens', budget.maxOutputTokens), max: budget.maxOutputTokens, format: formatNumber }
  ];
  const recipes = mission.definitionOfDone?.recipes ?? [];
  return (
    <div className="grid gap-3">
      <DetailList items={[
        {
          label: 'Mission root',
          mono: true,
          value: isRoot || !mission.rootAgentId
            ? (mission.rootAgentId ?? 'Not reported')
            : <Link to="/agents/$agentId" params={{ agentId: mission.rootAgentId }} className="hover:underline">{mission.rootAgentId}</Link>
        },
        { label: 'Mission state', value: <StatusBadge status={mission.state} /> },
        { label: 'Members', value: `${formatNumber(mission.members)} (${formatNumber(mission.activeChildren)} active of ${formatNumber(budget.maxConcurrentChildren)} allowed)` },
        { label: 'Deadline', value: mission.deadlineAt ? formatDateTime(mission.deadlineAt) : 'Not reported' },
        { label: 'Wall time limit', value: typeof budget.maxDurationSeconds === 'number' ? formatDuration(budget.maxDurationSeconds * 1_000) : 'Not reported' },
        { label: 'Definition of Done', value: recipes.length ? recipes.join(', ') : 'None — the mission cannot be verified' }
      ]} />
      <ul className="grid gap-3 sm:grid-cols-3" aria-label="Mission budget pool">
        {rows.map((row) => {
          const utilization = budgetUtilization(row.used, row.max);
          return (
            <li key={row.label} className="grid gap-1 rounded-md border bg-background p-3">
              <span className="text-xs text-muted-foreground">{row.label}</span>
              <span className="text-sm tabular-nums">{usageOf(row.used, row.max, row.format)} ({percentLabel(utilization)})</span>
              <BudgetMeter utilization={utilization} label={`${row.label} against the pool`} />
            </li>
          );
        })}
      </ul>
      <p className="text-xs text-muted-foreground">Committed counts what running agents hold at their full caps plus what finished agents were charged.</p>
    </div>
  );
}

function AgentPlacement({ agent }: { agent: Agent }) {
  const items = [];
  if (agent.worktree) {
    items.push(
      { label: 'Worktree', mono: true, value: agent.worktree.name ?? 'Not reported' },
      { label: 'Worktree branch', mono: true, value: agent.worktree.branch ?? 'Not reported' },
      { label: 'Worktree state', value: <StatusBadge status={agent.worktree.state} /> }
    );
  }
  if (agent.supervision) {
    items.push({
      label: 'Stuck-loop guard',
      value: `${formatNumber(agent.supervision.repeatedFailures)} repeated failing calls${agent.supervision.steered ? '; the runner steered the agent' : ''}`
    });
    const advice = agent.supervision.advice;
    if (advice?.advisory && advice.action) {
      items.push({ label: 'Supervision advice', value: supervisionAdviceLabel(advice) });
    }
  }
  return items.length ? <DetailList items={items} /> : null;
}

const SUPERVISION_ACTION_LABELS = { continue: 'continue', steer: 'steer the agent', cancel: 'cancel the run' } as const;

/** The Decision Plane suggestion, labelled advisory: it never acts on the run, the owner decides. */
function supervisionAdviceLabel(advice: AgentSupervisionAdvice): string {
  const confidence = typeof advice.confidence === 'number' ? `${Math.round(advice.confidence * 100)}% confidence` : 'confidence not reported';
  const calls = typeof advice.toolCalls === 'number' ? `, at ${formatNumber(advice.toolCalls)} tool calls` : '';
  return `Advisory only: suggests ${SUPERVISION_ACTION_LABELS[advice.action ?? 'continue']} (${confidence}${calls}). The runner does not act on it.`;
}

function MissionVerdict({ result, pending, failed }: { result: AgentResult | undefined; pending: boolean; failed: boolean }) {
  if (pending) return <p className="text-sm text-muted-foreground">Reading the runner verdict…</p>;
  if (failed || !result) return <p className="text-sm text-muted-foreground">The runner verdict is unavailable while the agent runs or when agent autonomy is off.</p>;
  const verification = result.verification;
  if (!verification) {
    return <p className="text-sm text-muted-foreground">Not verified yet. Only a passing runner-side verification makes this mission VERIFIED.</p>;
  }
  return <VerificationEvidence verification={verification} />;
}

export function VerificationEvidence({ verification }: { verification: AgentVerification }) {
  const reason = verificationCodeLabel(verification.code);
  return (
    <div className="grid gap-3" aria-label="Verification evidence">
      <DetailList items={[
        { label: 'Verification', value: <StatusBadge status={verification.state} /> },
        { label: 'Reason', value: reason ?? 'None' },
        { label: 'Attempt', value: formatNumber(verification.attempt) },
        { label: 'Current', value: verification.stale ? 'Stale — an agent joined the mission after this verification' : 'Yes' },
        { label: 'Head', mono: true, value: verification.headSha ?? 'Not reported' },
        { label: 'Finished', value: verification.finishedAt ? formatDateTime(verification.finishedAt) : 'Still running' },
        ...(verification.remediationAgentId
          ? [{ label: 'Remediation agent', mono: true, value: <Link to="/agents/$agentId" params={{ agentId: verification.remediationAgentId }} className="hover:underline">{verification.remediationAgentId}</Link> }]
          : [])
      ]} />
      {verification.reconciled?.length ? (
        <div className="grid gap-1">
          <h3 className="text-sm font-medium">Reconciled agents</h3>
          <ul className="grid gap-1 text-sm">
            {verification.reconciled.map((entry) => (
              <li key={entry.agentId} className="flex flex-wrap gap-2">
                <span className="font-mono text-xs">{entry.agentId}</span>
                <span className="text-muted-foreground">{entry.branch ?? 'shared checkout'}</span>
                <span>{entry.merged ? 'merged' : 'not merged'}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {verification.conflicts?.length ? (
        <div className="grid gap-1">
          <h3 className="text-sm font-medium">Conflicts</h3>
          <ul className="grid gap-1 text-sm">
            {verification.conflicts.map((conflict) => (
              <li key={conflict.agentId}><span className="font-mono text-xs">{conflict.agentId}</span>: {(conflict.paths ?? []).join(', ') || 'no paths reported'}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {verification.pathFindings?.length ? (
        <div className="grid gap-1">
          <h3 className="text-sm font-medium">Refused paths</h3>
          <ul className="grid gap-1 text-sm">
            {verification.pathFindings.map((finding) => <li key={`${finding.rule}:${finding.path}`}><span className="font-mono text-xs">{finding.path}</span> ({finding.rule})</li>)}
          </ul>
        </div>
      ) : null}
      {verification.recipes?.length ? (
        <div className="grid gap-2">
          <h3 className="text-sm font-medium">Recipes</h3>
          {verification.recipes.map((recipe) => (
            <details key={recipe.name} className="rounded-md border bg-background p-2 text-sm" open={recipe.ok === false}>
              <summary className="cursor-pointer">
                {recipe.name}: {recipe.ok ? 'passed' : 'failed'}
                {typeof recipe.exitCode === 'number' ? `, exit ${recipe.exitCode}` : ''}
                {recipe.errorCode ? `, ${recipe.errorCode}` : ''}, {formatDuration(recipe.durationMs)}
              </summary>
              {recipe.outputTail ? <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap font-mono text-xs">{recipe.outputTail}</pre> : null}
            </details>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Run the runner-side verifier. One idempotency key per intent: a retry after a lost answer
 * replays the same verification instead of starting a second one, and changing the
 * remediation choice is a new intent with a new key (the runner refuses a reused key with a
 * changed payload).
 */
function MissionVerifyControl({ agentId, workspaceId, remediateSuggested, invalidate }: {
  agentId: string; workspaceId: string | undefined; remediateSuggested: boolean; invalidate: () => Promise<unknown>;
}) {
  const remediateId = useId();
  const [remediate, setRemediate] = useState(false);
  const idempotency = useIdempotencyKey();
  const verify = useBffMutation({
    mutationFn: ({ remediate: fix, idempotencyKey }: { remediate: boolean; idempotencyKey: string }) => apiClient.request(bffPath('agents', agentId, 'verify'), {
      method: 'POST',
      body: { ...(workspaceId ? { workspaceId } : {}), idempotencyKey, remediate: fix }
    }),
    successToast: (body) => verificationToast(body),
    errorTitle: 'The mission was not verified',
    onSuccess: () => { idempotency.renew(); void invalidate(); }
  });
  return (
    <div className="grid gap-3 border-t pt-3">
      <div className="flex items-center gap-2">
        <Checkbox id={remediateId} checked={remediate} onCheckedChange={(value) => { setRemediate(value === true); idempotency.renew(); }} />
        <Label htmlFor={remediateId}>Spawn a remediation agent if verification fails and budget remains</Label>
      </div>
      {remediateSuggested ? <p className="text-xs text-muted-foreground">The last verification failed and the pool still has budget.</p> : null}
      <div>
        <Button onClick={() => { verify.mutateAsync({ remediate, idempotencyKey: idempotency.current() }).catch(() => undefined); }} disabled={verify.isPending}>
          <ShieldCheckIcon aria-hidden="true" />{verify.isPending ? 'Verifying…' : 'Verify mission'}
        </Button>
      </div>
    </div>
  );
}

/** The runner answers at once: a started verification, a replay, or a precondition that blocked it. */
function verificationToast(body: unknown): string {
  const verification = body && typeof body === 'object' ? (body as { data?: { verification?: AgentVerification } }).data?.verification : undefined;
  if (verification?.state === 'BLOCKED') return `Verification blocked: ${verificationCodeLabel(verification.code) ?? 'see the evidence'}`;
  return verification?.state === 'RUNNING' ? 'Verification started' : 'Verification recorded';
}
