import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ApiClientModule from '@/lib/api-client';
import { ConflictError } from '@/lib/api-client';
import { TypesafeSection } from './typesafe-section';

const api = vi.hoisted(() => ({ get: vi.fn(), request: vi.fn() }));
vi.mock('@/lib/api-client', async (importOriginal) => ({
  ...await importOriginal<typeof ApiClientModule>(),
  apiClient: api
}));

// Obviously fake: a placeholder, never a real credential.
const FAKE_KEY = `ts_fake_${'K'.repeat(24)}`;
const ID = 'icr_12345678901234567890';
const STATUS = { data: { configured: false, enabled: true, endpoint: 'https://api.typesafe.example/v1', model: 'typesafe-small' } };
const stored = (generation: number) => ({ data: { credentials: [{ id: ID, integration: 'typesafe', label: 'TypeSafe', status: 'ACTIVE', activeVersion: generation, generation, createdAt: 1, updatedAt: 1 }] } });
const NONE = { data: { credentials: [] } };

function setup(credentials: unknown[]) {
  const answers = [...credentials];
  api.get.mockImplementation((path: string) => {
    if (path === '/typesafe/status') return Promise.resolve(STATUS);
    return Promise.resolve(answers.length > 1 ? answers.shift() : answers[0]);
  });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={queryClient}><TypesafeSection /></QueryClientProvider>);
  return { queryClient, user: userEvent.setup() };
}

/** Everything the query cache holds, serialised: a key value must never be in it. */
const cacheDump = (queryClient: QueryClient) => JSON.stringify(queryClient.getQueryCache().getAll().map((query) => [query.queryKey, query.state.data]));

beforeEach(() => {
  api.get.mockReset();
  api.request.mockReset();
});
afterEach(() => { window.sessionStorage.clear(); window.localStorage.clear(); });

describe('TypeSafe key panel', () => {
  it('saves a first key fenced on generation 0 and clears the field before the answer', async () => {
    const { queryClient, user } = setup([NONE, stored(1)]);
    let settle: (value: unknown) => void = () => undefined;
    api.request.mockImplementation(() => new Promise((resolve) => { settle = resolve; }));
    const field = await screen.findByLabelText('API key (write-only, never shown again)');
    expect(field).toHaveAttribute('type', 'password');
    expect(screen.queryByRole('link', { name: /classic Dashboard/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Remove key' })).toBeNull();
    await user.type(field, FAKE_KEY);
    await user.click(screen.getByRole('button', { name: 'Save key' }));
    expect(field).toHaveValue('');
    expect(api.request).toHaveBeenCalledWith('/integration-credentials', {
      method: 'POST', body: { integration: 'typesafe', label: 'TypeSafe', value: FAKE_KEY, expectedGeneration: 0 }
    });
    settle({ data: stored(1).data.credentials[0] });
    await waitFor(() => expect(screen.getByTestId('typesafe-status')).toHaveTextContent('TypeSafe key saved.'));
    await screen.findByRole('button', { name: 'Replace key' });
    expect(cacheDump(queryClient)).not.toContain(FAKE_KEY);
    expect(JSON.stringify({ ...window.localStorage }) + JSON.stringify({ ...window.sessionStorage })).not.toContain(FAKE_KEY);
    expect(document.body.innerHTML).not.toContain(FAKE_KEY);
    expect(document.body.textContent).not.toContain(ID);
  });

  it('refuses an empty key without a request', async () => {
    const { user } = setup([NONE]);
    await user.click(await screen.findByRole('button', { name: 'Save key' }));
    expect(screen.getByTestId('typesafe-status')).toHaveTextContent('Enter the TypeSafe API key to save.');
    expect(api.request).not.toHaveBeenCalled();
  });

  it('rotates with the loaded generation, and a 409 reloads the panel and asks for the key again', async () => {
    const { user } = setup([stored(3), stored(4)]);
    api.request.mockRejectedValue(new ConflictError(409, 'Integration credential changed.', 'conflict'));
    const field = await screen.findByLabelText('Replacement API key (write-only, never shown again)');
    await user.type(field, FAKE_KEY);
    await user.click(screen.getByRole('button', { name: 'Replace key' }));
    expect(api.request).toHaveBeenCalledWith(`/integration-credentials/${ID}/rotate`, { method: 'PUT', body: { value: FAKE_KEY, expectedGeneration: 3 } });
    await waitFor(() => expect(screen.getByTestId('typesafe-status')).toHaveTextContent('changed after you opened Settings'));
    expect(field).toHaveValue('');
    await waitFor(() => expect(screen.getByText('4')).toBeInTheDocument());
    expect(api.get.mock.calls.filter(([path]) => path === '/integration-credentials')).toHaveLength(2);

    api.request.mockResolvedValue({ data: {} });
    await user.type(field, FAKE_KEY);
    await user.click(screen.getByRole('button', { name: 'Replace key' }));
    expect(api.request).toHaveBeenLastCalledWith(`/integration-credentials/${ID}/rotate`, { method: 'PUT', body: { value: FAKE_KEY, expectedGeneration: 4 } });
  });

  it('removes only after confirmation, fenced on the loaded generation', async () => {
    const { user } = setup([stored(2), NONE]);
    api.request.mockResolvedValue({ data: {} });
    await user.click(await screen.findByRole('button', { name: 'Remove key' }));
    const dialog = screen.getByRole('alertdialog', { name: 'Remove TypeSafe key?' });
    expect(api.request).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole('button', { name: 'Remove key' }));
    expect(api.request).toHaveBeenCalledWith(`/integration-credentials/${ID}`, { method: 'DELETE', body: { expectedGeneration: 2 } });
    await waitFor(() => expect(screen.getByTestId('typesafe-status')).toHaveTextContent('TypeSafe key removed.'));
    await screen.findByRole('button', { name: 'Save key' });
  });

  it('reloads the panel and asks for a review when a removal hits a changed key', async () => {
    const { user } = setup([stored(2), stored(5)]);
    api.request.mockRejectedValue(new ConflictError(409, 'Integration credential changed.', 'conflict'));
    await user.click(await screen.findByRole('button', { name: 'Remove key' }));
    await user.click(within(screen.getByRole('alertdialog', { name: 'Remove TypeSafe key?' })).getByRole('button', { name: 'Remove key' }));
    expect(api.request).toHaveBeenCalledWith(`/integration-credentials/${ID}`, { method: 'DELETE', body: { expectedGeneration: 2 } });
    await waitFor(() => expect(screen.getByTestId('typesafe-status')).toHaveTextContent('review it before removing the key'));
    await waitFor(() => expect(api.get.mock.calls.filter(([path]) => path === '/integration-credentials')).toHaveLength(2));
    expect(screen.getByRole('button', { name: 'Remove key' })).toBeInTheDocument();
  });

  it('withholds the key form when key storage is unavailable', async () => {
    api.get.mockImplementation((path: string) => (path === '/typesafe/status' ? Promise.resolve(STATUS) : Promise.reject(new Error('down'))));
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={queryClient}><TypesafeSection /></QueryClientProvider>);
    expect(await screen.findByText(/TypeSafe key storage is unavailable/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /key/ })).toBeNull();
  });
});
