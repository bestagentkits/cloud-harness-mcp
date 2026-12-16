import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ApiClientModule from '@/lib/api-client';
import { ClientValidationError } from '@/lib/bff-mutation';
import { RuntimeAccountsPage } from './runtime-accounts-page';
import { accountInput, safeVerificationUrl, type RuntimeAccount, type SignIn } from './runtime-accounts-model';

const api = vi.hoisted(() => ({ get: vi.fn(), request: vi.fn() }));
vi.mock('@/lib/api-client', async (importOriginal) => ({
  ...await importOriginal<typeof ApiClientModule>(),
  apiClient: api
}));

const CONNECTION = `acct_${'a'.repeat(24)}`;
const API_CONNECTION = `acct_${'b'.repeat(24)}`;
const CREDENTIAL = `cred_${'c'.repeat(24)}`;
const SIGN_IN = `signin_${'s'.repeat(24)}`;

const native: RuntimeAccount = {
  connectionId: CONNECTION, provider: 'openai', runtimeKinds: ['codex'], authMode: 'native-subscription', credentialId: null,
  status: 'auth_required', grantRevision: 1, lastVerifiedAt: null, displayLabel: 'ChatGPT Plus', createdAt: 1, updatedAt: 1
};
const apiKey: RuntimeAccount = {
  ...native, connectionId: API_CONNECTION, authMode: 'api-key', credentialId: CREDENTIAL, status: 'active', grantRevision: 3, displayLabel: 'Work key'
};
const signIn = (state: SignIn['state'], extra: Partial<SignIn> = {}): SignIn => ({
  signInId: SIGN_IN, connectionId: CONNECTION, runtime: 'codex', state,
  verificationUrl: state === 'awaiting_user' ? 'https://auth.openai.com/codex/device' : null,
  userCode: state === 'awaiting_user' ? 'ABCD-12345' : null,
  failure: null, startedAt: 1, expiresAt: 900_001, updatedAt: 2, ...extra
});

let signInStates: SignIn[];

function setup(accounts: RuntimeAccount[] = [native, apiKey], nativeSignIn: Record<string, string> = { codex: 'available', 'claude-code': 'unsupported' }) {
  api.get.mockImplementation((path: string) => {
    if (path === '/runtime-accounts') return Promise.resolve({ data: { accounts, nativeSignIn, signIns: [] } });
    if (path === `/runtime-account-sign-ins/${SIGN_IN}`) return Promise.resolve({ data: { signIn: signInStates.length > 1 ? signInStates.shift() : signInStates[0] } });
    return Promise.resolve({ data: {} });
  });
  api.request.mockImplementation((path: string, options?: { method?: string }) => {
    if (path === '/provider-credentials') {
      return Promise.resolve({ data: { credentials: [{ id: CREDENTIAL, label: 'OpenAI prod', provider: 'openai', authMode: 'bearer', status: 'ACTIVE', activeVersion: 1 }] } });
    }
    if (path === '/runtime-accounts' && options?.method === 'POST') return Promise.resolve({ data: { account: apiKey } });
    if (path === `/runtime-accounts/${CONNECTION}/sign-in`) return Promise.resolve({ data: { signIn: signIn('starting') } });
    if (path === `/runtime-account-sign-ins/${SIGN_IN}/cancel`) return Promise.resolve({ data: { signIn: signIn('cancelled') } });
    return Promise.resolve({ data: {} });
  });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={queryClient}><RuntimeAccountsPage /></QueryClientProvider>);
  return userEvent.setup();
}

beforeEach(() => {
  api.get.mockReset();
  api.request.mockReset();
  signInStates = [signIn('awaiting_user')];
  sessionStorage.clear();
  localStorage.clear();
});

describe('runtime accounts page', () => {
  it('lists accounts with status and per-CLI sign-in availability', async () => {
    setup();
    const table = await screen.findByRole('table');
    expect(within(table).getByText('ChatGPT Plus')).toBeInTheDocument();
    expect(within(table).getByText('Sign-in required')).toBeInTheDocument();
    expect(within(table).getByText('Active')).toBeInTheDocument();
    expect(screen.getByText(/No headless sign-in in the pinned CLI yet/u)).toBeInTheDocument();
    // Only the native account offers a sign-in.
    expect(screen.getByRole('button', { name: 'Sign in ChatGPT Plus' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Sign in Work key' })).toBeNull();
  });

  it('runs a sign-in showing only the URL and code, polls it, and keeps nothing in browser storage', async () => {
    signInStates = [signIn('awaiting_user'), signIn('succeeded')];
    const user = setup();
    await user.click(await screen.findByRole('button', { name: 'Sign in ChatGPT Plus' }));
    await waitFor(() => expect(api.request).toHaveBeenCalledWith(`/runtime-accounts/${CONNECTION}/sign-in`, { method: 'POST', body: {} }));
    expect(await screen.findByTestId('runtime-account-user-code')).toHaveTextContent('ABCD-12345');
    const link = screen.getByRole('link', { name: /auth\.openai\.com\/codex\/device/u });
    expect(link).toHaveAttribute('href', 'https://auth.openai.com/codex/device');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    expect(JSON.stringify({ ...sessionStorage })).not.toContain('ABCD-12345');
    expect(JSON.stringify({ ...localStorage })).not.toContain('ABCD-12345');
    await waitFor(() => expect(screen.queryByTestId('runtime-account-sign-in')).toBeNull(), { timeout: 8_000 });
  }, 15_000);

  it('cancels an open sign-in', async () => {
    const user = setup();
    await user.click(await screen.findByRole('button', { name: 'Sign in ChatGPT Plus' }));
    await user.click(await screen.findByRole('button', { name: 'Cancel sign-in' }));
    await waitFor(() => expect(api.request).toHaveBeenCalledWith(`/runtime-account-sign-ins/${SIGN_IN}/cancel`, { method: 'POST', body: {} }));
  });

  it('revokes after confirmation, fenced on the grant revision', async () => {
    const user = setup();
    await user.click(await screen.findByRole('button', { name: 'Revoke Work key' }));
    expect(api.request).not.toHaveBeenCalledWith(expect.stringContaining('/revoke'), expect.anything());
    await user.click(await screen.findByRole('button', { name: 'Revoke account' }));
    await waitFor(() => expect(api.request).toHaveBeenCalledWith(`/runtime-accounts/${API_CONNECTION}/revoke`, { method: 'POST', body: { expectedGrantRevision: 3 } }));
  });

  it('deletes after confirmation', async () => {
    const user = setup();
    await user.click(await screen.findByRole('button', { name: 'Delete ChatGPT Plus' }));
    await user.click(await screen.findByRole('button', { name: 'Delete account' }));
    await waitFor(() => expect(api.request).toHaveBeenCalledWith(`/runtime-accounts/${CONNECTION}`, { method: 'DELETE', body: { expectedGrantRevision: 1 } }));
  });

  it('creates an API-key account from a stored credential and sends no key', async () => {
    const user = setup([]);
    await user.click(await screen.findByRole('button', { name: 'Add account' }));
    const dialog = await screen.findByTestId('runtime-account-create-dialog');
    await user.type(within(dialog).getByLabelText('Label'), 'Work key');
    await waitFor(() => expect(within(dialog).getByRole('option', { name: 'OpenAI prod (openai)' })).toBeInTheDocument());
    await user.selectOptions(within(dialog).getByLabelText('Provider key'), CREDENTIAL);
    await user.click(within(dialog).getByLabelText('Codex CLI'));
    expect(within(dialog).queryByLabelText('Claude Code')).toBeNull();
    await user.click(within(dialog).getByRole('button', { name: 'Add account' }));
    await waitFor(() => expect(api.request).toHaveBeenCalledWith('/runtime-accounts', {
      method: 'POST', body: { authMode: 'api-key', credentialId: CREDENTIAL, runtimeKinds: ['codex'], displayLabel: 'Work key' }
    }));
  });
});

describe('runtime accounts model', () => {
  it('builds strict inputs and refuses incomplete ones', () => {
    expect(accountInput({ mode: 'native-subscription', label: ' Plus ', credentialId: '', runtime: 'codex', runtimeKinds: [] }))
      .toEqual({ authMode: 'native-subscription', runtime: 'codex', displayLabel: 'Plus' });
    expect(() => accountInput({ mode: 'api-key', label: 'Key', credentialId: '', runtime: '', runtimeKinds: ['codex'] })).toThrow(ClientValidationError);
    expect(() => accountInput({ mode: 'api-key', label: 'Key', credentialId: CREDENTIAL, runtime: '', runtimeKinds: [] })).toThrow(ClientValidationError);
    expect(() => accountInput({ mode: 'api-key', label: ' ', credentialId: CREDENTIAL, runtime: '', runtimeKinds: ['codex'] })).toThrow(ClientValidationError);
  });

  it('renders only https verification addresses', () => {
    expect(safeVerificationUrl('https://auth.openai.com/codex/device')).toBe('https://auth.openai.com/codex/device');
    expect(safeVerificationUrl('javascript:alert(1)')).toBeUndefined();
    expect(safeVerificationUrl('http://auth.openai.com/codex/device')).toBeUndefined();
    expect(safeVerificationUrl(null)).toBeUndefined();
  });
});
