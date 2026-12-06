import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ApiClientModule from '@/lib/api-client';
import { KnowledgeSuggestionsSection } from './knowledge-suggestions-section';
import { defaultsBody, defaultsFrom, parseDefaultsDraft, pinNeedsConfirmation, recipeSummary, repositorySummary, staleRecipes, withRecipe } from './project-defaults-model';
import { ProjectDefaultsSection } from './project-defaults-section';

const api = vi.hoisted(() => ({ get: vi.fn(), request: vi.fn() }));
vi.mock('@/lib/api-client', async (importOriginal) => ({
  ...await importOriginal<typeof ApiClientModule>(),
  apiClient: api
}));

const projectId = `prj_${'a'.repeat(24)}`;
const environmentId = `env_${'e'.repeat(24)}`;
const otherEnvironmentId = `env_${'f'.repeat(24)}`;
const environments = [{ id: environmentId, name: 'Staging' }, { id: otherEnvironmentId, name: 'Production' }];

function renderWith(children: ReactNode) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={queryClient}>{children}</QueryClientProvider>);
  return userEvent.setup();
}

beforeEach(() => { api.get.mockReset(); api.request.mockReset(); });
// The Radix checkbox measures itself; jsdom has no ResizeObserver.
beforeAll(() => {
  if (!('ResizeObserver' in globalThis)) vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});

describe('project defaults model', () => {
  const saved = defaultsFrom({ data: { generation: 2, defaults: { environmentId, repositoryUrl: 'https://github.com/acme/api' }, environmentConfirmedAt: 10, updatedAt: 10 } }, projectId);

  it('asks for confirmation only when the environment pin is new or changed', () => {
    expect(pinNeedsConfirmation(saved, { environmentId })).toBe(false);
    expect(pinNeedsConfirmation(saved, { environmentId: otherEnvironmentId })).toBe(true);
    expect(pinNeedsConfirmation(saved, { repositoryUrl: 'https://github.com/acme/api' })).toBe(false);
    expect(pinNeedsConfirmation({ ...saved, environmentConfirmedAt: null }, { environmentId })).toBe(true);
  });

  it('fences the write on the read generation and sends the confirmation only for a pin change', () => {
    expect(defaultsBody(saved, { environmentId }, true)).toEqual({ defaults: { environmentId }, expectedGeneration: 2 });
    expect(defaultsBody(saved, { environmentId: otherEnvironmentId }, true)).toEqual({ defaults: { environmentId: otherEnvironmentId }, expectedGeneration: 2, confirmEnvironmentInjection: true });
    expect(defaultsBody(saved, null, false)).toEqual({ defaults: null, expectedGeneration: 2 });
  });

  it('parses the editor text and reads malformed bodies as empty', () => {
    expect(parseDefaultsDraft('  ')).toEqual({ ok: true, defaults: null });
    expect(parseDefaultsDraft('[1]').ok).toBe(false);
    expect(parseDefaultsDraft('{').ok).toBe(false);
    expect(defaultsFrom({ data: 'nope' }, projectId)).toMatchObject({ generation: 0, defaults: null });
    expect(repositorySummary({ repositories: [{ url: 'https://github.com/acme/docs', alias: 'docs', access: 'read-only' }], primaryRepositoryAlias: 'docs' }))
      .toEqual(['docs: https://github.com/acme/docs (read-only) (primary)']);
  });
});

describe('project recipe defaults', () => {
  const DIGEST = 'd'.repeat(64);
  const test = { repository: 'acme/api', name: 'test', manifestDigest: DIGEST };
  const lint = { repository: 'acme/api', name: 'lint', manifestDigest: DIGEST };

  it('adds, replaces and removes a recipe, dropping the field once none is left', () => {
    const one = withRecipe({ preset: 'safe-coding' }, test, true);
    expect(one).toEqual({ preset: 'safe-coding', recipes: [test] });
    expect(withRecipe(one, lint, true).recipes).toEqual([test, lint]);
    // Re-picking pins the current approval's digest instead of keeping a stale one.
    expect(withRecipe({ recipes: [{ ...test, manifestDigest: 'e'.repeat(64) }] }, test, true).recipes).toEqual([test]);
    expect(withRecipe(one, test, false)).toEqual({ preset: 'safe-coding' });
    expect(recipeSummary(withRecipe(one, lint, true))).toEqual(['acme/api: test', 'acme/api: lint']);
  });

  it('flags listed recipes the owner no longer approves at the listed digest', () => {
    expect(staleRecipes({ recipes: [test, lint] }, [test])).toEqual([lint]);
    expect(staleRecipes({ recipes: [test] }, [{ ...test, manifestDigest: 'e'.repeat(64) }])).toEqual([test]);
    expect(staleRecipes(null, [test])).toEqual([]);
  });
});

describe('ProjectDefaultsSection', () => {
  it('summarises the saved defaults', async () => {
    api.get.mockResolvedValue({ data: { projectId, generation: 1, defaults: { repositoryUrl: 'https://github.com/acme/api', environmentId, preset: 'safe-coding' }, environmentConfirmedAt: 5, updatedAt: 5 } });
    renderWith(<ProjectDefaultsSection projectId={projectId} environments={environments} />);
    expect(await screen.findByText('https://github.com/acme/api')).toBeInTheDocument();
    expect(screen.getByText(/Staging \(authorized/u)).toBeInTheDocument();
    expect(screen.getByText('safe-coding')).toBeInTheDocument();
    expect(api.get).toHaveBeenCalledWith(`/projects/${projectId}/defaults`, expect.anything());
  });

  it('blocks saving a new environment pin until the owner authorizes it, then sends the confirmation', async () => {
    api.get.mockResolvedValue({ data: { projectId, generation: 0, defaults: null, environmentConfirmedAt: null, updatedAt: null } });
    api.request.mockResolvedValue({ data: {} });
    const user = renderWith(<ProjectDefaultsSection projectId={projectId} environments={environments} />);
    await user.click(await screen.findByRole('button', { name: 'Edit defaults' }));
    const dialog = await screen.findByTestId('project-defaults-dialog');
    fireEvent.change(within(dialog).getByLabelText('Defaults (JSON)'), { target: { value: JSON.stringify({ repositoryUrl: 'https://github.com/acme/api', environmentId }) } });
    expect(within(dialog).getByTestId('environment-pin-confirmation')).toHaveTextContent('Staging');
    const save = within(dialog).getByRole('button', { name: 'Save defaults' });
    expect(save).toBeDisabled();
    await user.click(within(dialog).getByRole('checkbox'));
    await user.click(save);
    await waitFor(() => expect(api.request).toHaveBeenCalledWith(`/projects/${projectId}/defaults`, {
      method: 'PUT',
      body: { defaults: { repositoryUrl: 'https://github.com/acme/api', environmentId }, expectedGeneration: 0, confirmEnvironmentInjection: true }
    }));
  });

  it('lists listed task recipes and lets the owner pick approved ones, read only while editing', async () => {
    const DIGEST = 'd'.repeat(64);
    const approved = (name: string, state = 'approved') => ({
      repository: 'acme/api', name, state, detected: null,
      approved: { argv: ['npm', 'run', name], source: 'package.json', manifestDigest: DIGEST, approvedAt: '2026-12-01T00:00:00.000Z', commit: '' }
    });
    api.get.mockImplementation(async (path: string) => path === '/agent-policies/recipes'
      ? { data: { recipes: [approved('test'), approved('lint', 'changed'), { repository: 'acme/api', name: 'build', state: 'suggested', detected: null, approved: null }], truncated: false } }
      : { data: { projectId, generation: 2, defaults: { repositoryUrl: 'https://github.com/acme/api', preset: 'safe-coding', recipes: [{ repository: 'acme/api', name: 'typecheck', manifestDigest: 'e'.repeat(64) }] }, environmentConfirmedAt: null, updatedAt: 1 } });
    api.request.mockResolvedValue({ data: {} });
    const user = renderWith(<ProjectDefaultsSection projectId={projectId} environments={environments} />);
    expect(await screen.findByText('acme/api: typecheck')).toBeInTheDocument();
    expect(api.get).not.toHaveBeenCalledWith('/agent-policies/recipes', expect.anything());

    await user.click(screen.getByRole('button', { name: 'Edit defaults' }));
    const dialog = await screen.findByTestId('project-defaults-dialog');
    const picker = within(dialog).getByTestId('project-recipes-picker');
    const options = await within(picker).findByRole('list', { name: 'Approved task recipes' });
    // Only approved recipes are offered; a suggestion is not.
    expect(within(options).getAllByRole('checkbox')).toHaveLength(2);
    expect(within(options).getByText(/manifest changed since approval/u)).toBeInTheDocument();
    expect(within(picker).getByTestId('stale-project-recipes')).toHaveTextContent('acme/api · typecheck');

    await user.click(within(options).getByRole('checkbox', { name: /test/u }));
    await user.click(within(dialog).getByRole('button', { name: 'Save defaults' }));
    await waitFor(() => expect(api.request).toHaveBeenCalledWith(`/projects/${projectId}/defaults`, {
      method: 'PUT',
      body: {
        defaults: {
          repositoryUrl: 'https://github.com/acme/api', preset: 'safe-coding',
          recipes: [{ repository: 'acme/api', name: 'typecheck', manifestDigest: 'e'.repeat(64) }, { repository: 'acme/api', name: 'test', manifestDigest: DIGEST }]
        },
        expectedGeneration: 2
      }
    }));
  });

  it('refuses invalid JSON without sending anything', async () => {
    api.get.mockResolvedValue({ data: { projectId, generation: 3, defaults: { preset: 'research' }, environmentConfirmedAt: null, updatedAt: 1 } });
    const user = renderWith(<ProjectDefaultsSection projectId={projectId} environments={environments} />);
    await user.click(await screen.findByRole('button', { name: 'Edit defaults' }));
    const dialog = await screen.findByTestId('project-defaults-dialog');
    fireEvent.change(within(dialog).getByLabelText('Defaults (JSON)'), { target: { value: '{ nope' } });
    await user.click(within(dialog).getByRole('button', { name: 'Save defaults' }));
    expect(await within(dialog).findByTestId('form-error')).toHaveTextContent('Enter valid JSON');
    expect(api.request).not.toHaveBeenCalled();
  });
});

describe('KnowledgeSuggestionsSection', () => {
  const suggestion = {
    suggestionId: `kns_${'s'.repeat(24)}`, projectId, workspaceId: `ws_${'w'.repeat(24)}`, agentId: `agent_${'c'.repeat(24)}`, generation: 1,
    trigger: 'failure', title: 'Runbook: agent run ended FAILED', content: 'Agent ended FAILED.', status: 'pending', knowledgeItemId: null,
    createdAt: new Date().toISOString(), decidedAt: null
  };

  it('lists pending suggestions and accepts one with the owner edits', async () => {
    api.get.mockResolvedValue({ data: { suggestions: [suggestion] } });
    api.request.mockResolvedValue({ data: { ...suggestion, status: 'accepted' } });
    const user = renderWith(<KnowledgeSuggestionsSection projectId={projectId} />);
    await user.click(await screen.findByRole('button', { name: `Save ${suggestion.title} as knowledge` }));
    const dialog = await screen.findByTestId('knowledge-suggestion-accept');
    const note = within(dialog).getByLabelText('Note');
    await user.clear(note);
    await user.type(note, 'Run npm ci first.');
    await user.click(within(dialog).getByRole('button', { name: 'Save knowledge' }));
    await waitFor(() => expect(api.request).toHaveBeenCalledWith(`/knowledge-suggestions/${suggestion.suggestionId}/review`, {
      method: 'POST', body: { decision: 'accept', title: suggestion.title, content: 'Run npm ci first.' }
    }));
    expect(api.get).toHaveBeenCalledWith(`/projects/${projectId}/knowledge-suggestions`, expect.objectContaining({ query: { status: 'pending' } }));
  });

  it('dismisses a suggestion', async () => {
    api.get.mockResolvedValue({ data: { suggestions: [suggestion] } });
    api.request.mockResolvedValue({ data: { ...suggestion, status: 'dismissed' } });
    const user = renderWith(<KnowledgeSuggestionsSection projectId={projectId} />);
    await user.click(await screen.findByRole('button', { name: `Dismiss ${suggestion.title}` }));
    await waitFor(() => expect(api.request).toHaveBeenCalledWith(`/knowledge-suggestions/${suggestion.suggestionId}/review`, { method: 'POST', body: { decision: 'dismiss' } }));
  });

  it('shows an empty state when nothing is pending', async () => {
    api.get.mockResolvedValue({ data: { suggestions: [] } });
    renderWith(<KnowledgeSuggestionsSection projectId={projectId} />);
    expect(await screen.findByText('No pending suggestions')).toBeInTheDocument();
  });
});
