import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ApiClientModule from '@/lib/api-client';
import { DefaultProfilePanel } from './default-profile-panel';
import type { ModelProfile } from './models-types';

const api = vi.hoisted(() => ({ get: vi.fn(), request: vi.fn() }));
vi.mock('@/lib/api-client', async (importOriginal) => ({
  ...await importOriginal<typeof ApiClientModule>(),
  apiClient: api
}));

const profile = (id: string, status: string): ModelProfile => ({
  id, displayName: id.toUpperCase(), status, generation: 1, credentialId: 'cred_12345678901234567890',
  activeRevisionId: `rev_${id}`, activeRevision: { id: `rev_${id}` }
} as unknown as ModelProfile);

const PROFILES = [profile('fast', 'ACTIVE'), profile('deep', 'ACTIVE'), profile('off', 'DISABLED')];

function setup(current: { profileId: string | null; generation: number } | Error) {
  api.request.mockImplementation((path: string, options?: { method?: string; body?: { profileId: string | null } }) => {
    if (options?.method === 'PUT') return Promise.resolve({ data: { profileId: options.body?.profileId ?? null, generation: 2, updatedAt: 2 } });
    if (path === '/agent-model-default-profile') return current instanceof Error ? Promise.reject(current) : Promise.resolve({ data: { ...current, updatedAt: null } });
    return Promise.resolve({ data: {} });
  });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={queryClient}><DefaultProfilePanel profiles={PROFILES} /></QueryClientProvider>);
  return userEvent.setup();
}

beforeEach(() => { api.request.mockReset(); api.get.mockReset(); });

describe('default model profile panel', () => {
  it('offers only active profiles and saves the choice fenced on the generation', async () => {
    const user = setup({ profileId: null, generation: 0 });
    const select = await screen.findByLabelText('Default for subagent spawns');
    const options = Array.from((select as HTMLSelectElement).options).map((option) => option.value);
    expect(options).toEqual(['', 'fast', 'deep']);
    expect(screen.getByRole('button', { name: 'Save default' })).toBeDisabled();
    await user.selectOptions(select, 'deep');
    await user.click(screen.getByRole('button', { name: 'Save default' }));
    await waitFor(() => expect(api.request).toHaveBeenCalledWith('/agent-model-default-profile', { method: 'PUT', body: { profileId: 'deep', expectedGeneration: 0 } }));
  });

  it('clears the default with null', async () => {
    const user = setup({ profileId: 'fast', generation: 3 });
    const select = await screen.findByLabelText('Default for subagent spawns');
    await waitFor(() => expect(select).toHaveValue('fast'));
    await user.selectOptions(select, '');
    await user.click(screen.getByRole('button', { name: 'Save default' }));
    await waitFor(() => expect(api.request).toHaveBeenCalledWith('/agent-model-default-profile', { method: 'PUT', body: { profileId: null, expectedGeneration: 3 } }));
  });

  it('warns when the saved default is not active', async () => {
    setup({ profileId: 'off', generation: 1 });
    expect(await screen.findByText(/Default off is not active/u)).toBeInTheDocument();
  });

  it('shows unavailable and offers no change when the default cannot be read', async () => {
    setup(new Error('down'));
    expect(await screen.findByText('Default model profile unavailable.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save default' })).toBeNull();
  });
});
