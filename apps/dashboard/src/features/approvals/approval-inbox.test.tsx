import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ApiClientModule from '@/lib/api-client';
import { ApiError } from '@/lib/api-client';
import { bffQuery } from '@/lib/bff-query';
import { ApprovalInbox } from './approval-inbox';

const api = vi.hoisted(() => ({ get: vi.fn(), request: vi.fn() }));
vi.mock('@/lib/api-client', async (importOriginal) => ({
  ...await importOriginal<typeof ApiClientModule>(),
  apiClient: api
}));

const ID = `apv_${'a'.repeat(32)}`;
const DIGEST = 'd'.repeat(64);
const WEAKENING = 'w'.repeat(64);
const future = new Date(Date.now() + 3_600_000).toISOString();
const agentItem = {
  approvalId: ID, kind: 'agent_action', state: 'PENDING', title: 'Run tests', summary: 'test held by a project rule',
  subject: { type: 'agent', id: `agent_${'c'.repeat(24)}` }, workspaceId: `ws_${'e'.repeat(24)}`, decidable: true, digest: DIGEST,
  dashboardUrl: '/dashboard/approvals', createdAt: new Date().toISOString(), expiresAt: future, decidedAt: null, rememberable: true, risk: null
};
const activation = {
  ...agentItem, approvalId: `oar_${'b'.repeat(32)}`, kind: 'activation', title: 'Enable a model profile', decidable: false, digest: null,
  rememberable: false, dashboardUrl: '/dashboard/models', subject: { type: 'model_profile', id: 'fast' }
};
const PREVIEW = {
  approvalId: ID, scope: 'project', projectId: `prj_${'1'.repeat(32)}`, changes: [{ path: 'rules.test', before: null, after: 'allow' }],
  weakenings: ['allows test without approval'], weakeningDigest: WEAKENING, expectedVersion: 2,
  scopeWarning: 'Every test action in this project will run without approval.'
};

function Harness({ onDecided }: { onDecided: () => Promise<unknown> }) {
  const query = useQuery({ ...bffQuery<unknown>('/approvals', { state: 'PENDING' }), retry: false });
  return <ApprovalInbox query={query} onDecided={onDecided} />;
}

function setup(items: unknown[] | Error = [agentItem, activation]) {
  api.get.mockImplementation(() => (items instanceof Error ? Promise.reject(items) : Promise.resolve({ data: { items, nextCursor: null } })));
  const onDecided = vi.fn(async () => undefined);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={queryClient}><Harness onDecided={onDecided} /></QueryClientProvider>);
  return { user: userEvent.setup(), onDecided };
}

beforeEach(() => { api.get.mockReset(); api.request.mockReset(); });

describe('approval inbox', () => {
  it('groups items by kind and links a link-only item to its settings page instead of deciding it', async () => {
    setup();
    const agentGroup = await screen.findByTestId('approval-group-agent_action');
    expect(within(agentGroup).getByRole('button', { name: 'Approve: Run tests' })).toBeInTheDocument();
    expect(within(agentGroup).getByRole('button', { name: 'Approve and remember: Run tests' })).toBeInTheDocument();
    const activationGroup = screen.getByTestId('approval-group-activation');
    expect(within(activationGroup).queryByRole('button')).toBeNull();
    expect(within(activationGroup).getByRole('link', { name: 'Open settings' })).toHaveAttribute('href', '/dashboard/models');
  });

  it('hides Approve & remember when the runner did not mark the item rememberable', async () => {
    setup([{ ...agentItem, rememberable: false }]);
    await screen.findByRole('button', { name: 'Approve: Run tests' });
    expect(screen.queryByRole('button', { name: 'Approve and remember: Run tests' })).toBeNull();
  });

  it('previews the rule, shows its weakenings and scope, and confirms with only the preview values', async () => {
    const { user, onDecided } = setup();
    api.request.mockImplementation((path: string) => Promise.resolve(path.endsWith('/remember-preview') ? { data: PREVIEW } : { data: {} }));
    await user.click(await screen.findByRole('button', { name: 'Approve and remember: Run tests' }));
    const preview = await screen.findByTestId('remember-preview');
    expect(preview).toHaveTextContent('Every test action in this project will run without approval.');
    expect(preview).toHaveTextContent('rules.test: unset → allow');
    expect(within(preview).getByTestId('remember-weakenings')).toHaveTextContent('allows test without approval');
    await user.click(screen.getByRole('button', { name: 'Approve and write rule' }));
    await waitFor(() => expect(onDecided).toHaveBeenCalled());
    expect(api.request).toHaveBeenCalledWith(`/approvals/${ID}/remember-preview`, { method: 'POST', body: {} });
    expect(api.request).toHaveBeenLastCalledWith(`/approvals/${ID}/decision`, {
      method: 'POST', body: { decision: 'approve', digest: DIGEST, remember: { expectedVersion: 2, weakeningDigest: WEAKENING } }
    });
  });

  it('refreshes and writes nothing when the preview is refused', async () => {
    const { user, onDecided } = setup();
    api.request.mockRejectedValue(new ApiError(422, 'not allowed', 'remember_not_allowed'));
    await user.click(await screen.findByRole('button', { name: 'Approve and remember: Run tests' }));
    await waitFor(() => expect(onDecided).toHaveBeenCalled());
    expect(screen.queryByTestId('remember-preview')).toBeNull();
    expect(api.request).toHaveBeenCalledTimes(1);
  });

  it('denies with the reviewed digest and no remember', async () => {
    const { user } = setup();
    api.request.mockResolvedValue({ data: {} });
    await user.click(await screen.findByRole('button', { name: 'Deny: Run tests' }));
    await user.click(screen.getByRole('button', { name: 'Deny' }));
    await waitFor(() => expect(api.request).toHaveBeenCalledWith(`/approvals/${ID}/decision`, { method: 'POST', body: { decision: 'deny', digest: DIGEST } }));
  });

  it('reads the owner-only detail of an agent action only when opened, and shows how much was cut', async () => {
    const { user } = setup();
    const detail = {
      kind: 'agent_action', actionClass: 'test', repository: 'acme/widgets', branch: 'agent/fix', command: ['curl', '-H', 'Authorization: Bearer [REDACTED]'],
      commandTokenCount: 40, paths: ['src/a.ts', 'src/b.ts'], pathCount: 75, payloadHash: 'b'.repeat(64), diff: { files: 2, additions: 12, deletions: null }
    };
    const list = api.get.getMockImplementation()!;
    api.get.mockImplementation((path: string, options: unknown) => (path === `/approvals/${ID}` ? Promise.resolve({ data: { item: agentItem, detail } }) : list(path, options)));
    const toggle = await screen.findByRole('button', { name: 'Show details: Run tests' });
    expect(api.get).not.toHaveBeenCalledWith(`/approvals/${ID}`, expect.anything());
    await user.click(toggle);
    const shown = await screen.findByTestId('approval-detail');
    expect(api.get).toHaveBeenCalledWith(`/approvals/${ID}`, expect.anything());
    expect(within(shown).getByTestId('approval-detail-command')).toHaveTextContent('curl -H "Authorization: Bearer [REDACTED]" … 37 more arguments');
    expect(within(shown).getByTestId('approval-detail-paths')).toHaveTextContent('src/a.ts');
    expect(shown).toHaveTextContent('Paths (75)');
    expect(shown).toHaveTextContent('and 73 more');
    expect(within(shown).getByTestId('approval-detail-edit')).toHaveTextContent('2 files, +12 lines (lines replaced not known)');
    expect(shown).toHaveTextContent('b'.repeat(64));
    expect(screen.getByRole('button', { name: 'Hide details: Run tests' })).toHaveAttribute('aria-expanded', 'true');
  });

  it('lists a review bundle\'s staged edits with their line counts and never offers Approve & Remember for it', async () => {
    const bundleItem = { ...agentItem, title: 'Review bundle: 2 deferred edits (+5 -1)', rememberable: false };
    const { user } = setup([bundleItem]);
    const detail = {
      kind: 'agent_action', actionClass: 'edit', repository: 'acme/widgets', branch: null, command: [], commandTokenCount: 0,
      paths: ['src/a.ts', 'src/new.ts'], pathCount: 2, payloadHash: DIGEST, diff: { files: 2, additions: 5, deletions: 1 },
      bundle: { entryCount: 3, entries: [
        { path: 'src/a.ts', created: false, additions: 3, deletions: 1 },
        { path: 'src/new.ts', created: true, additions: 2, deletions: 0 }
      ] }
    };
    const list = api.get.getMockImplementation()!;
    api.get.mockImplementation((path: string, options: unknown) => (path === `/approvals/${ID}` ? Promise.resolve({ data: { item: bundleItem, detail } }) : list(path, options)));
    expect(screen.queryByRole('button', { name: /Approve and remember/u })).not.toBeInTheDocument();
    await user.click(await screen.findByRole('button', { name: `Show details: ${bundleItem.title}` }));
    const shown = await screen.findByTestId('approval-detail');
    const entries = within(shown).getByTestId('approval-detail-bundle');
    expect(within(entries).getAllByRole('listitem').map((entry) => entry.textContent)).toEqual(['src/a.tsmodified +3 −1', 'src/new.tsnew file +2 −0']);
    expect(shown).toHaveTextContent('Staged edits (3), outside the checkout until approved');
    expect(shown).toHaveTextContent('and 1 more');
    expect(within(shown).queryByTestId('approval-detail-paths')).not.toBeInTheDocument();
  });

  it('says the detail is unavailable when the read carries none', async () => {
    const { user } = setup();
    const list = api.get.getMockImplementation()!;
    api.get.mockImplementation((path: string, options: unknown) => (path === `/approvals/${ID}` ? Promise.resolve({ data: { item: agentItem } }) : list(path, options)));
    await user.click(await screen.findByRole('button', { name: 'Show details: Run tests' }));
    expect(await screen.findByTestId('approval-detail-unavailable')).toBeInTheDocument();
  });

  it('says the inbox is unavailable instead of empty when the read fails', async () => {
    setup(new Error('down'));
    expect(await screen.findByTestId('approval-inbox-unavailable')).toBeInTheDocument();
    expect(screen.queryByText('Nothing is waiting on you.')).toBeNull();
  });
});
