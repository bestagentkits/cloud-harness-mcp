import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ApiClientModule from '@/lib/api-client';
import { ApiError } from '@/lib/api-client';
import { readTaskRecipes, RECIPES_PATH, TaskRecipesPanel } from './task-recipes-panel';

const api = vi.hoisted(() => ({ get: vi.fn(), request: vi.fn() }));
vi.mock('@/lib/api-client', async (importOriginal) => ({
  ...await importOriginal<typeof ApiClientModule>(),
  apiClient: api
}));

const DIGEST_A = 'a'.repeat(64);
const DIGEST_B = 'b'.repeat(64);
const AT = '2026-12-01T10:00:00.000Z';

const COMMIT = 'c'.repeat(40);
const detected = (name: string, digest = DIGEST_A) => ({
  argv: ['npm', 'run', name], source: 'package.json', manifestDigest: digest, detectedAt: AT, commit: COMMIT,
  review: { scripts: [{ name: `pre${name}`, command: 'node setup.js' }, { name, command: `run-${name}` }], npmrc: true, truncated: false }
});
const approved = (name: string, digest = DIGEST_A) => ({ argv: ['npm', 'run', name], source: 'package.json', manifestDigest: digest, approvedAt: AT });

const RECIPES = [
  { repository: 'acme/widgets', name: 'test', state: 'suggested', detected: detected('test'), approved: null },
  { repository: 'acme/widgets', name: 'lint', state: 'changed', detected: detected('lint', DIGEST_B), approved: approved('lint') },
  { repository: 'acme/widgets', name: 'build', state: 'approved', detected: detected('build'), approved: approved('build') },
  { repository: 'acme/widgets', name: 'typecheck', state: 'missing', detected: null, approved: approved('typecheck') }
];

function setup(recipes: unknown[] | Error = RECIPES, truncated = false) {
  api.get.mockImplementation((path: string) => {
    if (path !== RECIPES_PATH) return Promise.resolve({ data: {} });
    return recipes instanceof Error ? Promise.reject(recipes) : Promise.resolve({ data: { recipes, truncated } });
  });
  api.request.mockResolvedValue({ data: { recipe: {} } });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={queryClient}><TaskRecipesPanel /></QueryClientProvider>);
  return userEvent.setup();
}

beforeEach(() => { api.request.mockReset(); api.get.mockReset(); });

describe('readTaskRecipes', () => {
  it('drops entries without a repository, a name or a known state', () => {
    const body = { data: { recipes: [RECIPES[0], { name: 'test', state: 'suggested' }, { repository: 'a/b', state: 'approved' }, { repository: 'a/b', name: 'test', state: 'trusted' }, 'junk'], truncated: true } };
    const { recipes, truncated } = readTaskRecipes(body);
    expect(recipes.map((recipe) => recipe.name)).toEqual(['test']);
    expect(recipes[0]?.detected).toEqual({
      argv: ['npm', 'run', 'test'], source: 'package.json', manifestDigest: DIGEST_A, at: AT, commit: COMMIT,
      review: { scripts: [{ name: 'pretest', command: 'node setup.js' }, { name: 'test', command: 'run-test' }], npmrc: true, makeRule: '', truncated: false }
    });
    expect(truncated).toBe(true);
    expect(readTaskRecipes(undefined)).toEqual({ recipes: [], truncated: false });
  });
});

describe('task recipes panel', () => {
  it('shows each state and offers approve only for an unapproved detection and revoke only for an approval', async () => {
    setup();
    const table = await screen.findByTestId('task-recipes-table');
    for (const label of ['Suggested', 'Changed since approval', 'Approved', 'No longer defined']) expect(within(table).getByText(label, { selector: '[data-tone]' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Approve test' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Approve lint' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Approve build' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Approve typecheck' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Revoke test' })).toBeNull();
    for (const name of ['lint', 'build', 'typecheck']) expect(screen.getByRole('button', { name: `Revoke ${name}` })).toBeInTheDocument();
  });

  it('approves the exact detected argv and digest after confirmation', async () => {
    const user = setup();
    await user.click(await screen.findByRole('button', { name: 'Approve lint' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText(new RegExp(DIGEST_B, 'u'))).toBeInTheDocument();
    // The owner sees the pinned script text with its hook, the .npmrc note and the commit, not only a digest.
    const review = within(dialog).getByTestId('task-recipe-review');
    expect(within(review).getByText(COMMIT)).toBeInTheDocument();
    expect(review).toHaveTextContent('in the workspace clone. That commit may have been made by an agent, not pushed by you.');
    expect(within(review).getByText('prelint')).toBeInTheDocument();
    expect(within(review).getByText('node setup.js')).toBeInTheDocument();
    expect(within(review).getByText('run-lint')).toBeInTheDocument();
    expect(within(review).getByText(/\.npmrc is pinned/u)).toBeInTheDocument();
    expect(api.request).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole('button', { name: 'Approve recipe' }));
    await waitFor(() => expect(api.request).toHaveBeenCalledWith(`${RECIPES_PATH}/approve`, {
      method: 'POST', body: { repository: 'acme/widgets', name: 'lint', argv: ['npm', 'run', 'lint'], manifestDigest: DIGEST_B }
    }));
    expect(await screen.findByTestId('task-recipes-status')).toHaveTextContent('Approved lint for acme/widgets.');
  });

  it('shows the Makefile rule of a Makefile recipe', async () => {
    const user = setup([{ repository: 'acme/widgets', name: 'build', state: 'suggested', approved: null,
      detected: { argv: ['make', 'build'], source: 'Makefile', manifestDigest: DIGEST_A, detectedAt: AT, commit: COMMIT, review: { makeRule: 'build:\n\tgo build ./...', truncated: true } } }]);
    await user.click(await screen.findByRole('button', { name: 'Approve build' }));
    const review = within(await screen.findByRole('alertdialog')).getByTestId('task-recipe-review');
    expect(within(review).getByText(/go build/u).textContent).toBe('build:\n\tgo build ./...');
    expect(within(review).getByText(/Long text is cut here/u)).toBeInTheDocument();
  });

  it('revokes an approval by repository and name', async () => {
    const user = setup();
    await user.click(await screen.findByRole('button', { name: 'Revoke typecheck' }));
    const dialog = await screen.findByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: 'Revoke approval' }));
    await waitFor(() => expect(api.request).toHaveBeenCalledWith(`${RECIPES_PATH}/revoke`, { method: 'POST', body: { repository: 'acme/widgets', name: 'typecheck' } }));
  });

  it('reports a refused approval instead of claiming success', async () => {
    const user = setup();
    api.request.mockRejectedValue(new ApiError(409, 'The recipe changed since it was listed.', 'CONFLICT'));
    await user.click(await screen.findByRole('button', { name: 'Approve test' }));
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Approve recipe' }));
    await waitFor(() => expect(screen.getByTestId('task-recipes-status')).not.toHaveTextContent('Approved test'));
    await waitFor(() => expect(screen.getByTestId('task-recipes-status').textContent).not.toBe(''));
  });

  it('explains when nothing is detected and when the list is truncated', async () => {
    setup([]);
    expect(await screen.findByText(/No recipes detected yet/u)).toBeInTheDocument();
  });

  it('notes a truncated list', async () => {
    setup(RECIPES.slice(0, 1), true);
    expect(await screen.findByText('Showing the first 1 recipes.')).toBeInTheDocument();
  });

  it('shows the error state when the recipes cannot be read', async () => {
    setup(new Error('down'));
    await waitFor(() => expect(screen.queryByTestId('task-recipes-table')).toBeNull());
    expect(await screen.findByRole('button', { name: /retry/iu })).toBeInTheDocument();
  });
});
