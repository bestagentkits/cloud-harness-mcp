import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ApiClientModule from '@/lib/api-client';
import { AgentMissionSection } from './agent-mission';
import { type Agent, type AgentResult, canVerifyMission } from './agent-model';

const api = vi.hoisted(() => ({ get: vi.fn(), request: vi.fn() }));
vi.mock('@/lib/api-client', async (importOriginal) => ({
  ...await importOriginal<typeof ApiClientModule>(),
  apiClient: api
}));
// Links need a router; the mission panel only renders them as plain anchors here.
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children }: { children: ReactNode }) => <a href="#agent">{children}</a>
}));

const ROOT = `agent_${'r'.repeat(24)}`;
const CHILD = `agent_${'c'.repeat(24)}`;
const mission = {
  rootAgentId: ROOT, state: 'OPEN', activeChildren: 0, members: 3, deadlineAt: '2026-08-17T01:00:00.000Z',
  budget: { maxCostMicros: 3_000, maxInputTokens: 300, maxOutputTokens: 30, maxDurationSeconds: 600, maxConcurrentChildren: 2 },
  reserved: { costMicros: 0, inputTokens: 0, outputTokens: 0 }, settled: { costMicros: 1_500, inputTokens: 150, outputTokens: 15 },
  remaining: { costMicros: 1_500, inputTokens: 150, outputTokens: 15 }, definitionOfDone: { recipes: ['test', 'lint'] }
};
const failedVerification = {
  verificationId: `ver_${'a'.repeat(32)}`, rootAgentId: ROOT, state: 'FAILED', code: 'RECIPE_FAILED', attempt: 1,
  baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40), remediationAgentId: null, stale: false,
  startedAt: '2026-08-17T00:01:00.000Z', finishedAt: '2026-08-17T00:02:00.000Z',
  reconciled: [{ agentId: CHILD, branch: 'mission-aaaaaaaa-cccccccc', commitSha: 'c'.repeat(40), merged: true }],
  conflicts: [], pathFindings: [],
  recipes: [{ name: 'test', ok: false, exitCode: 1, errorCode: null, durationMs: 40, outputTail: 'expected 1 to be 2' }]
};

function setup(agent: Agent, result: AgentResult) {
  api.get.mockImplementation((path: string) => path === `/agents/${agent.agentId}/result` ? Promise.resolve({ data: result }) : Promise.resolve({ data: {} }));
  api.request.mockResolvedValue({ data: { verification: failedVerification, replayed: false } });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const invalidate = vi.fn(async () => undefined);
  render(<QueryClientProvider client={queryClient}><AgentMissionSection agent={agent} workspaceId={undefined} invalidate={invalidate} /></QueryClientProvider>);
  return { user: userEvent.setup(), invalidate };
}

beforeEach(() => { api.get.mockReset(); api.request.mockReset(); });

describe('agent mission panel', () => {
  it('renders nothing for an agent outside a mission', () => {
    const queryClient = new QueryClient();
    const { container } = render(<QueryClientProvider client={queryClient}><AgentMissionSection agent={{ agentId: ROOT, status: 'SUCCEEDED' }} workspaceId={undefined} invalidate={async () => undefined} /></QueryClientProvider>);
    expect(container).toBeEmptyDOMElement();
    expect(api.get).not.toHaveBeenCalled();
  });

  it('labels the supervision suggestion advisory and offers no action for it', () => {
    const queryClient = new QueryClient();
    render(<QueryClientProvider client={queryClient}><AgentMissionSection agent={{
      agentId: CHILD, status: 'RUNNING',
      supervision: {
        repeatedFailures: 2, steered: false,
        advice: { advisory: true, decisionId: 'dec_1', action: 'cancel', confidence: 0.82, looping: 0.9, toolCalls: 14, evaluatedAt: '2026-08-17T00:01:00.000Z' }
      }
    }} workspaceId={undefined} invalidate={async () => undefined} /></QueryClientProvider>);
    expect(screen.getByText('Supervision advice')).toBeInTheDocument();
    expect(screen.getByText(/Advisory only: suggests cancel the run \(82% confidence, at 14 tool calls\)\. The runner does not act on it\./u)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /cancel/iu })).toBeNull();
  });

  it('shows the pool, the failing recipe evidence, and verifies with one key per intent', async () => {
    const { user, invalidate } = setup(
      { agentId: ROOT, status: 'SUCCEEDED', mission },
      { agentId: ROOT, outcome: 'FAILED', nextAction: 'REMEDIATE', mission, verification: failedVerification }
    );
    expect(await screen.findByText('A Definition of Done recipe failed')).toBeInTheDocument();
    expect(screen.getByText('test, lint')).toBeInTheDocument();
    expect(screen.getByText('expected 1 to be 2')).toBeInTheDocument();
    expect(screen.getByLabelText('Mission budget pool')).toHaveTextContent('50%');
    await user.click(screen.getByRole('checkbox'));
    await user.click(screen.getByRole('button', { name: 'Verify mission' }));
    await waitFor(() => expect(api.request).toHaveBeenCalledTimes(1));
    const [path, options] = api.request.mock.calls[0] as [string, { method: string; body: { idempotencyKey: string; remediate: boolean } }];
    expect(path).toBe(`/agents/${ROOT}/verify`);
    expect(options).toMatchObject({ method: 'POST', body: { remediate: true } });
    expect(options.body.idempotencyKey.length).toBeGreaterThanOrEqual(8);
    await waitFor(() => expect(invalidate).toHaveBeenCalled());
    // An accepted verification renews the key, so the next click is a new intent.
    await user.click(screen.getByRole('button', { name: 'Verify mission' }));
    await waitFor(() => expect(api.request).toHaveBeenCalledTimes(2));
    expect((api.request.mock.calls[1] as [string, { body: { idempotencyKey: string } }])[1].body.idempotencyKey).not.toBe(options.body.idempotencyKey);
  });

  it('offers no Verify action on a child or on a verified root', async () => {
    setup({ agentId: CHILD, status: 'SUCCEEDED', mission, worktree: { name: 'mission-aaaaaaaa-cccccccc', branch: 'mission-aaaaaaaa-cccccccc', state: 'READY' } },
      { agentId: CHILD, outcome: 'UNVERIFIED', nextAction: 'NONE', mission });
    expect(await screen.findByText('Worktree branch')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Verify mission' })).toBeNull();
    expect(canVerifyMission({ agentId: ROOT, mission }, { outcome: 'VERIFIED', nextAction: 'NONE' })).toBe(false);
    expect(canVerifyMission({ agentId: ROOT, mission }, { nextAction: 'VERIFY' })).toBe(true);
    expect(canVerifyMission({ agentId: CHILD, mission }, { nextAction: 'VERIFY' })).toBe(false);
  });
});
