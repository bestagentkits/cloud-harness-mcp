import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { ApiError, apiClient, ConflictError } from '@/lib/api-client';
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

const nativeAccount = `acct_${'n'.repeat(24)}`;
const keyAccount = `acct_${'k'.repeat(24)}`;
const signedOutAccount = `acct_${'o'.repeat(24)}`;
const LAUNCH_OPTIONS = {
  runtimes: [
    { runtime: 'pi-coding', enabled: true, available: true, unavailableReason: null, cliVersion: null, supportedVersions: null, adapterRevision: null, modelApis: ['openai-completions', 'openai-responses'] },
    { runtime: 'pi-durable', enabled: false, available: false, unavailableReason: 'disabled', cliVersion: null, supportedVersions: null, adapterRevision: null, modelApis: ['openai-completions', 'openai-responses'] },
    { runtime: 'codex', enabled: true, available: true, unavailableReason: null, cliVersion: '0.178.0', supportedVersions: { min: '0.170.0', maxExclusive: '0.180.0' }, adapterRevision: 2, modelApis: ['openai-responses'] },
    { runtime: 'claude-code', enabled: true, available: false, unavailableReason: 'unsupported-version', cliVersion: '1.0.0', supportedVersions: { min: '2.0.0', maxExclusive: '3.0.0' }, adapterRevision: 1, modelApis: ['anthropic-messages'] }
  ],
  nativeLogin: { codex: true, 'claude-code': false },
  accountAdmission: false
};
const account = (connectionId: string, overrides: Record<string, unknown>) => ({
  connectionId, provider: 'openai', runtimeKinds: ['codex'], authMode: 'native-subscription', credentialId: null, status: 'active',
  grantRevision: 1, lastVerifiedAt: null, displayLabel: 'Account', createdAt: 1, updatedAt: 1, ...overrides
});
const ACCOUNTS = [
  account(nativeAccount, { displayLabel: 'My ChatGPT' }),
  account(keyAccount, { displayLabel: 'Team key', authMode: 'api-key', credentialId: 'cred_x' }),
  account(signedOutAccount, { displayLabel: 'Old login', status: 'auth_required' })
];

function renderDialog({ workspaces = WORKSPACES, spawn = async () => ({ data: { agentId, status: 'SPAWNING', replayed: false } }), workspaceId, profiles = () => PROFILES, gatewayFails = false, launch, accounts = ACCOUNTS }: {
  workspaces?: { workspaceId: string }[];
  spawn?: (path: string, options: { body: Record<string, unknown> }) => Promise<unknown>;
  workspaceId?: string;
  profiles?: () => unknown[];
  gatewayFails?: boolean;
  /** The instance's launch options; absent, the read fails and only the default engine is offered. */
  launch?: unknown;
  accounts?: unknown[];
} = {}) {
  const get = vi.spyOn(apiClient, 'get').mockImplementation((async (path: string) => {
    if (path === '/workspaces') return { data: { workspaces } };
    if (path === '/agent-launch-options' && launch) return { data: launch };
    if (path === '/runtime-accounts') return { data: { accounts, nativeSignIn: {}, signIns: [] } };
    const detail = workspaces.find((workspace) => path === `/workspaces/${workspace.workspaceId}`);
    if (detail) return { data: { ...detail, generation: 1 } };
    throw new ApiError(404, 'workspace not found', 'not_found');
  }) as never);
  const request = vi.spyOn(apiClient, 'request').mockImplementation((async (path: string, options?: { method?: string; body: Record<string, unknown> }) => {
    if (path === '/agent-model-profiles') return { data: { profiles: profiles() } };
    if (path === '/agent-model-config-status') {
      if (gatewayFails) throw new ApiError(503, 'unavailable', 'unavailable');
      return { data: { status: { gatewaySynced: true } } };
    }
    return await spawn(path, options as { body: Record<string, unknown> });
  }) as never);
  const onSpawned = vi.fn();
  const onOpenChange = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(<QueryClientProvider client={client}><RunAgentDialog open onOpenChange={onOpenChange} onSpawned={onSpawned} workspaceId={workspaceId} /></QueryClientProvider>);
  const spawnCalls = () => request.mock.calls.filter(([path]) => String(path).endsWith('/agents'));
  const profileReads = () => request.mock.calls.filter(([path]) => path === '/agent-model-profiles').length;
  return { onSpawned, onOpenChange, spawnCalls, profileReads, get };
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
    renderDialog({ workspaces: [WORKSPACES[1]!] });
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
    // The cap is the hard ceiling; 100,000 input tokens at up to $2 (an unknown cache write costs at
    // most twice the $1 input price) and 20,000 output tokens at $4 cost at most $0.28 at list prices.
    expect(within(preview).getByText(/The run is stopped at the \$5\.00 cost cap\./)).toBeInTheDocument();
    expect(within(preview).getByText(/token caps cost at most \$0\.28/)).toBeInTheDocument();
    expect(preview).toHaveFocus();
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

  it('scopes the run to the workspace it was launched from, reading only that workspace', async () => {
    const { get } = renderDialog({ workspaceId: isolated });
    const workspace = within(await screen.findByRole('dialog')).getByLabelText('Workspace');
    await waitFor(() => expect(workspace).toHaveValue(isolated));
    expect(within(workspace).queryByRole('option', { name: /acme\/networked/ })).toBeNull();
    // The workspace itself and the instance's launch options; never the workspace list.
    await waitFor(() => expect(get.mock.calls.map(([path]) => path).sort()).toEqual(['/agent-launch-options', `/workspaces/${isolated}`]));
  });

  it('reloads the profiles and returns to the form when the chosen revision is no longer active', async () => {
    const nextRevision = `rev_${'s'.repeat(32)}`;
    let edited = false;
    const { spawnCalls, profileReads } = renderDialog({
      profiles: () => (edited
        ? [{ ...PROFILES[0], activeRevisionId: nextRevision, lastVerification: { revisionId: nextRevision, outcome: 'verified', checkedAt: 2 } }, PROFILES[1]]
        : PROFILES),
      spawn: async (_path, options) => {
        if (options.body.profileId === revisionId) {
          edited = true;
          throw new ApiError(404, 'unknown agent model profile', 'not_found');
        }
        return { data: { agentId, status: 'SPAWNING', replayed: false } };
      }
    });
    const dialog = await fillForm();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Review' }));
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Spawn agent' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('The profiles are reloaded');
    expect(within(dialog).getByRole('alert')).toHaveTextContent('check the Agents list first');
    expect(within(dialog).queryByRole('region', { name: 'Spawn preview' })).toBeNull();
    await waitFor(() => expect(within(dialog).getByLabelText('Model profile')).toHaveFocus());
    await waitFor(() => expect(profileReads()).toBe(2));

    fireEvent.click(within(dialog).getByRole('button', { name: 'Review' }));
    const preview = await within(dialog).findByRole('region', { name: 'Spawn preview' });
    expect(within(preview).getByText(new RegExp(`revision ${nextRevision}`))).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Spawn agent' }));
    await waitFor(() => expect(spawnCalls()).toHaveLength(2));
    const bodies = spawnCalls().map(([, options]) => (options as { body: { profileId: string; idempotencyKey: string } }).body);
    expect(bodies[1]!.profileId).toBe(nextRevision);
    expect(bodies[1]!.idempotencyKey).not.toBe(bodies[0]!.idempotencyKey);
  });

  it('keeps the selected profile listed when the filter would hide it', async () => {
    renderDialog();
    const dialog = await fillForm();
    fireEvent.change(within(dialog).getByLabelText(/Find a profile/), { target: { value: 'paused' } });
    const profile = within(dialog).getByLabelText('Model profile');
    expect(within(profile).getByRole('option', { name: /Coding/ })).toBeInTheDocument();
    expect(profile).toHaveValue('coding');
  });

  it('leaves the workspace empty once the operator clears the preselected one', async () => {
    renderDialog();
    const workspace = within(await screen.findByRole('dialog')).getByLabelText('Workspace');
    await waitFor(() => expect(workspace).toHaveValue(isolated));
    fireEvent.change(workspace, { target: { value: '' } });
    expect(workspace).toHaveValue('');
  });

  it('says the gateway status is unknown when it cannot be read', async () => {
    renderDialog({ gatewayFails: true });
    expect(await within(await screen.findByRole('dialog')).findByText(/Gateway status unknown/)).toBeInTheDocument();
  });

  it('ties the operations error to its group', async () => {
    renderDialog();
    const dialog = await fillForm();
    fireEvent.change(within(dialog).getByLabelText('Permission preset'), { target: { value: 'custom' } });
    for (const name of ['List files', 'Read files', 'Search file contents']) fireEvent.click(within(dialog).getByRole('checkbox', { name }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Review' }));
    const group = within(dialog).getByRole('group', { name: 'What the agent may do' });
    await waitFor(() => expect(group).toHaveAccessibleDescription('Grant at least one operation.'));
  });
  it('offers only one engine and reads no accounts when the instance runs only the default engine', async () => {
    const { get } = renderDialog();
    const dialog = await fillForm();
    expect(within(dialog).queryByLabelText('Engine')).toBeNull();
    expect(within(dialog).queryByLabelText('Runtime account')).toBeNull();
    expect(get.mock.calls.map(([path]) => path)).not.toContain('/runtime-accounts');
  });

  it('offers the enabled engines with the CLI version, and refuses an out-of-range CLI', async () => {
    renderDialog({ launch: LAUNCH_OPTIONS });
    const dialog = await fillForm();
    const engine = await within(dialog).findByLabelText('Engine');
    expect(within(engine).queryByRole('option', { name: /Pi Durable/ })).toBeNull();
    expect(within(engine).getByRole('option', { name: 'Pi' })).toBeEnabled();
    expect(within(engine).getByRole('option', { name: 'Codex CLI 0.178.0' })).toBeEnabled();
    expect(within(engine).getByRole('option', { name: 'Claude Code 1.0.0 (unsupported CLI version; supported 2.0.0 up to, not including, 3.0.0)' })).toBeDisabled();
    fireEvent.change(engine, { target: { value: 'codex' } });
    expect(within(dialog).getByText(/Codex CLI 0\.178\.0 is installed, within the supported range\. Supported: 0\.170\.0 up to, not including, 0\.180\.0/)).toBeInTheDocument();
  });

  it('lists the accounts for a managed CLI with why each unusable one is refused, and spawns on the chosen one', async () => {
    const { spawnCalls } = renderDialog({ launch: LAUNCH_OPTIONS });
    const dialog = await fillForm();
    fireEvent.change(await within(dialog).findByLabelText('Engine'), { target: { value: 'codex' } });
    const accountSelect = within(dialog).getByLabelText('Runtime account');
    await waitFor(() => expect(within(accountSelect).getByRole('option', { name: /My ChatGPT · subscription/ })).toBeEnabled());
    expect(within(accountSelect).getByRole('option', { name: /Team key · API key \(needs runtime account admission, which is off on this instance\)/ })).toBeDisabled();
    expect(within(accountSelect).getByRole('option', { name: /Old login · subscription \(sign-in required\)/ })).toBeDisabled();
    fireEvent.change(accountSelect, { target: { value: nativeAccount } });
    expect(within(dialog).getByText(/The Model Gateway does not meter it/)).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Review' }));
    const preview = await within(dialog).findByRole('region', { name: 'Spawn preview' });
    expect(within(preview).getByText('Codex CLI 0.178.0')).toBeInTheDocument();
    expect(within(preview).getByText(/My ChatGPT/)).toBeInTheDocument();
    expect(within(preview).getByText(/the Model Gateway does not meter it/)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Spawn agent' }));
    await waitFor(() => expect(spawnCalls()).toHaveLength(1));
    expect((spawnCalls()[0]![1] as { body: Record<string, unknown> }).body).toMatchObject({ runtime: 'codex', accountConnectionId: nativeAccount });
  });

  it('refuses a profile whose API the managed CLI cannot drive through the gateway', async () => {
    const { spawnCalls } = renderDialog({ launch: LAUNCH_OPTIONS, profiles: () => [{ ...PROFILES[0], activeRevision: { ...PROFILES[0]!.activeRevision!, apiMode: 'chat-completions' } }] });
    const dialog = await fillForm();
    fireEvent.change(await within(dialog).findByLabelText('Engine'), { target: { value: 'codex' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Review' }));
    expect(await within(dialog).findByText(/Codex CLI cannot use this profile's API \(chat-completions\)/)).toBeInTheDocument();
    expect(within(dialog).queryByRole('region', { name: 'Spawn preview' })).toBeNull();
    expect(spawnCalls()).toEqual([]);
  });
});
