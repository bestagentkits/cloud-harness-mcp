import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ApiClientModule from '@/lib/api-client';
import { AgentRunRecordSection } from './agent-run-record';
import type { AgentRunRecord } from './agent-model';

const api = vi.hoisted(() => ({ get: vi.fn(), request: vi.fn() }));
vi.mock('@/lib/api-client', async (importOriginal) => ({
  ...await importOriginal<typeof ApiClientModule>(),
  apiClient: api
}));

const native = `acct_${'n'.repeat(24)}`;
const removed = `acct_${'r'.repeat(24)}`;

function show(record: AgentRunRecord) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><AgentRunRecordSection record={record} /></QueryClientProvider>);
}

/** The value cell beside a label in the detail list. */
async function valueOf(label: string): Promise<string | null | undefined> {
  return (await screen.findByText(label)).nextElementSibling?.textContent;
}

describe('agent run record', () => {
  beforeEach(() => {
    api.get.mockReset();
    api.get.mockImplementation((path: string) => path === '/runtime-accounts'
      ? Promise.resolve({ data: { accounts: [{ connectionId: native, displayLabel: 'My ChatGPT', authMode: 'native-subscription', runtimeKinds: ['codex'], status: 'active' }], nativeSignIn: {}, signIns: [] } })
      : Promise.reject(new Error(`unexpected read ${path}`)));
  });

  it('shows the CLI version, adapter revision, credential mode and the account by its label', async () => {
    show({ runtime: 'codex', cliVersion: '0.178.0', adapterRevision: 2, credentialMode: 'native-subscription', accountConnectionId: native });
    expect(await valueOf('Engine')).toBe('Codex CLI');
    expect(await valueOf('CLI version')).toBe('0.178.0');
    expect(await valueOf('Adapter revision')).toBe('2');
    expect(await valueOf('Credential mode')).toMatch(/Subscription sign-in \(not metered by the Model Gateway\)/);
    expect(await screen.findByText('My ChatGPT (Subscription sign-in)')).toBeInTheDocument();
  });

  it('reads no accounts for an API-key run without an account', async () => {
    show({ runtime: 'claude-code', cliVersion: '2.1.0', adapterRevision: 1, credentialMode: 'api-key', accountConnectionId: null });
    expect(await valueOf('Runtime account')).toBe('None');
    expect(await valueOf('Credential mode')).toBe('API key through the Model Gateway');
    expect(api.get).not.toHaveBeenCalled();
  });

  it('names an account deleted since by its opaque id', async () => {
    show({ runtime: 'codex', cliVersion: '0.178.0', adapterRevision: 2, credentialMode: 'api-key', accountConnectionId: removed });
    expect(await screen.findByText(`${removed} (no longer in your runtime accounts)`)).toBeInTheDocument();
  });
});
