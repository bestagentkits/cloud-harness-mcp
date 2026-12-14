import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ApiClientModule from '@/lib/api-client';
import { GitHubRepositoriesSection } from './github-repositories-section';

const api = vi.hoisted(() => ({ get: vi.fn(), request: vi.fn() }));
vi.mock('@/lib/api-client', async (importOriginal) => ({
  ...await importOriginal<typeof ApiClientModule>(),
  apiClient: api
}));

const DUPLICATE = 'Only part of the repositories of acme could be read (the listing bound, a failing page, or its time budget).';

beforeEach(() => {
  api.get.mockReset();
  api.request.mockReset();
});
afterEach(() => vi.restoreAllMocks());

describe('GitHub repositories section', () => {
  it('renders repeated warnings once each without React key collisions', async () => {
    api.get.mockResolvedValue({ data: {
      repositories: [], accounts: [], unreachableAccounts: [], userAuthorization: 'not_applicable',
      listedAt: '2026-12-14T00:00:00.000Z', synced: false, incomplete: true, warnings: [DUPLICATE, DUPLICATE]
    } });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={queryClient}><GitHubRepositoriesSection /></QueryClientProvider>);
    expect(await screen.findAllByText(DUPLICATE)).toHaveLength(2);
    expect(errors.mock.calls.flat().join(' ')).not.toMatch(/same key/);
  });
});
