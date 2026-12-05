import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { apiClient, ConflictError } from '@/lib/api-client';
import { RunAgentDialog } from './run-agent-dialog';

// The router `Link` needs a router; a plain anchor with the resolved path is enough here.
vi.mock('@tanstack/react-router', () => ({
  Link: ({ to, children, className }: { to: string; children: ReactNode; className?: string }) => <a className={className} href={`/dashboard${to}`}>{children}</a>
}));

const isolated = `ws_${'n'.repeat(24)}`;
const networked = `ws_${'d'.repeat(24)}`;
const agentId = `agent_${'a'.repeat(24)}`;
const revisionId = `rev_${'r'.repeat(32)}`;

const WORKSPACES = [
  { workspaceId: isolated, repositoryUrl: 'https://github.com/acme/isolated.git', status: 'ACTIVE', networkProfile: 'network-none' },
  { workspaceId: networked, repositoryUrl: 'https://github.com/acme/networked.git', status: 'ACTIVE', networkProfile: 'dependency-access' }
];
const PROFILES = [
  {
    id: 'coding', displayName: 'Coding', status: 'ACTIVE', generation: 2, activeRevisionId: revisionId,
    activeRevision: {
      credentialId: 'cred_x', model: 'gpt-5', apiMode: 'responses',
      pricing: { inputMicrosPerMillionTokens: 1_000_000, outputMicrosPerMillionTokens: 4_000_000 },
      limits: { maxInputTokens: 100_000, maxOutputTokens: 20_000, maxCostMicros: 5_000_000 },
      maxProxyOperations: ['files_list', 'files_read', 'grep_search', 'files_write']
    },
    lastVerification: { revisionId, outcome: 'verified', checkedAt: 1 }
  },
  { id: 'paused', displayName: 'Paused', status: 'DISABLED', generation: 1, activeRevisionId: null, activeRevision: null }
];

function renderDialog({ workspaces = WORKSPACES, spawn = async () => ({ data: { agentId, status: 'SPAWNING', replayed: false } }), workspaceId }: {
  workspaces?: unknown[];
  spawn?: (path: string, options: { body: Record<string, unknown> }) => Promise<unknown>;
  workspaceId?: string;
} = {}) {
  vi.spyOn(apiClient, 'get').mockImplementation(async () => ({ data: { workspaces } }) as never);
  const request = vi.spyOn(apiClient, 'request').mockImplementation((async (path: string, options?: { method?: string; body: Record<string, unknown> }) => {
    if (path === '/agent-model-profiles') return { data: { profiles: PROFILES } };
    if (path === '/agent-model-config-status') return { data: { status: { gatewaySynced: true } } };
    return await spawn(path, options as { body: Record<string, unknown> });
  }) as never);
  const onSpawned = vi.fn();
  const onOpenChange = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(<QueryClientProvider client={client}><RunAgentDialog open onOpenChange={onOpenChange} onSpawned={onSpawned} workspaceId={workspaceId} /></QueryClientProvider>);
  const spawnCalls = () => request.mock.calls.filter(([path]) => String(path).endsWith('/agents'));
  return { onSpawned, onOpenChange, spawnCalls };
}

async function fillForm() {
  const dialog = await screen.findByRole('dialog');
  const profile = within(dialog).getByLabelText('Model profile');
  await waitFor(() => expect(within(profile).getByRole('option', { name: /Coding/ })).toBeInTheDocument());
  fireEvent.change(profile, { target: { value: 'coding' } });
  fireEvent.change(within(dialog).getByLabelText('Task'), { target: { value: 'Summarise the README.' } });
  return dialog;
}

describe('Run Pi agent dialog', () => {
  it('labels the run as bounded and names what follow-up supports', async () => {
    renderDialog();
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/A bounded run, not a persistent session/)).toBeInTheDocument();
    expect(within(dialog).getByText(/steer it or queue a follow-up message/)).toBeInTheDocument();
  });

  it('shows network posture and profile state, offering only an isolated workspace and an ACTIVE profile', async () => {
    renderDialog();
    const dialog = await screen.findByRole('dialog');
    const workspace = within(dialog).getByLabelText('Workspace');
    await waitFor(() => expect(within(workspace).getByRole('option', { name: /acme\/networked/ })).toBeDisabled());
    expect(within(workspace).getByRole('option', { name: /acme\/networked.*network enabled/ })).toBeInTheDocument();
    expect(within(workspace).getByRole('option', { name: /acme\/isolated/ })).toBeEnabled();
    // The only eligible workspace is preselected.
    expect(workspace).toHaveValue(isolated);
    const profile = within(dialog).getByLabelText('Model profile');
    await waitFor(() => expect(within(profile).getByRole('option', { name: /Paused.*disabled/ })).toBeDisabled());
    expect(within(profile).getByRole('option', { name: /Coding · gpt-5 \(verified\)/ })).toBeEnabled();
  });

  it('guides to a No network workspace when none can run an agent, without offering to change one', async () => {
    renderDialog({ workspaces: [WORKSPACES[1]] });
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText(/No workspace can run an agent/)).toBeInTheDocument();
    expect(within(dialog).getByRole('link', { name: 'open one from Workspaces' })).toHaveAttribute('href', '/dashboard/workspaces');
    expect(within(dialog).getByLabelText('Workspace')).toHaveValue('');
  });

  it('previews permissions and the cost ceiling, then spawns the exact contract body and opens the agent', async () => {
    const { onSpawned, spawnCalls } = renderDialog();
    const dialog = await fillForm();
    expect(within(dialog).getByText(/Grants: List files, Read files, Search file contents\./)).toBeInTheDocument();
    expect(within(dialog).getByText(/Not allowed by this profile, so left out: Find symbols, Find symbol references/)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Review' }));

    const preview = await within(dialog).findByRole('region', { name: 'Spawn preview' });
    const granted = within(preview).getByRole('list', { name: 'Granted operations' });
    expect(within(granted).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['List files', 'Read files', 'Search file contents']);
    expect(within(preview).getByText(/Coding · gpt-5 · responses/)).toBeInTheDocument();
    // 100,000 input and 20,000 output tokens at list price cost less than the $5.00 cap.
    expect(within(preview).getByText(/At most \$0\.18/)).toBeInTheDocument();
    expect(spawnCalls()).toEqual([]);

    fireEvent.click(within(dialog).getByRole('button', { name: 'Spawn agent' }));
    await waitFor(() => expect(onSpawned).toHaveBeenCalledWith(agentId, isolated));
    expect(spawnCalls()).toHaveLength(1);
    const [path, options] = spawnCalls()[0]! as [string, { method: string; body: Record<string, unknown> }];
    expect(path).toBe(`/workspaces/${isolated}/agents`);
    expect(options.method).toBe('POST');
    expect(options.body).toEqual({
      prompt: 'Summarise the README.', profileId: revisionId, proxyOperations: ['files_list', 'files_read', 'grep_search'],
      idempotencyKey: expect.any(String), ttlSeconds: 900, maxInputTokens: 100_000, maxOutputTokens: 20_000, maxCostMicros: 5_000_000
    });
    expect(window.localStorage.length).toBe(0);
    expect(window.sessionStorage.length).toBe(0);
  });

  it('lets a custom grant pick only operations the profile allows', async () => {
    const { spawnCalls } = renderDialog();
    const dialog = await fillForm();
    fireEvent.change(within(dialog).getByLabelText('Permission preset'), { target: { value: 'custom' } });
    expect(within(dialog).getByRole('checkbox', { name: /Delete files \(not allowed by this profile\)/ })).toBeDisabled();
    fireEvent.click(within(dialog).getByRole('checkbox', { name: 'Write files' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Review' }));
    const preview = await within(dialog).findByRole('region', { name: 'Spawn preview' });
    expect(within(preview).getByText('(changes files)')).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Spawn agent' }));
    await waitFor(() => expect(spawnCalls()).toHaveLength(1));
    expect((spawnCalls()[0]![1] as { body: { proxyOperations: string[] } }).body.proxyOperations).toEqual(['files_list', 'files_read', 'grep_search', 'files_write']);
  });

  it('refuses caps above the profile before anything is sent', async () => {
    const { spawnCalls } = renderDialog();
    const dialog = await fillForm();
    fireEvent.change(within(dialog).getByLabelText('Cost cap (USD)'), { target: { value: '6' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Review' }));
    expect(await within(dialog).findByText('Enter an amount from $0 to $5.00.')).toBeInTheDocument();
    expect(within(dialog).queryByRole('region', { name: 'Spawn preview' })).toBeNull();
    expect(spawnCalls()).toEqual([]);
  });

  it('shows the runner refusal in the dialog and retries with the same idempotency key', async () => {
    let attempts = 0;
    const { onSpawned, spawnCalls } = renderDialog({
      spawn: async () => {
        attempts += 1;
        if (attempts === 1) throw new ConflictError(409, 'agents require a network-disabled workspace; open a separate workspace with networkProfile "network-none"', 'conflict');
        return { data: { agentId, status: 'RUNNING', replayed: true } };
      }
    });
    const dialog = await fillForm();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Review' }));
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Spawn agent' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('agents require a network-disabled workspace');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Spawn agent' }));
    await waitFor(() => expect(onSpawned).toHaveBeenCalledWith(agentId, isolated));
    const keys = spawnCalls().map(([, options]) => (options as { body: { idempotencyKey: string } }).body.idempotencyKey);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
  });

  it('scopes the run to the workspace it was launched from', async () => {
    renderDialog({ workspaceId: isolated });
    const workspace = within(await screen.findByRole('dialog')).getByLabelText('Workspace');
    await waitFor(() => expect(workspace).toHaveValue(isolated));
    expect(within(workspace).queryByRole('option', { name: /acme\/networked/ })).toBeNull();
  });
});
