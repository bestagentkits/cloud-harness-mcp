import { useQuery } from '@tanstack/react-query';
import { DetailList } from '@/components/data/detail-list';
import { Section } from '@/components/data/section';
import { AUTH_MODE_LABELS, RUNTIME_ACCOUNTS_READ, type RuntimeAccountList } from '@/features/runtime-accounts/runtime-accounts-model';
import { bffQuery } from '@/lib/bff-query';
import type { AgentRunRecord } from './agent-model';
import { ENGINE_LABELS, type EngineKind } from './launch-engine-model';

const CREDENTIAL_MODE_LABELS: Record<NonNullable<AgentRunRecord['credentialMode']>, string> = {
  'api-key': 'API key through the Model Gateway',
  'native-subscription': 'Subscription sign-in (not metered by the Model Gateway)'
};

function engineLabel(runtime: string | undefined): string {
  return runtime && runtime in ENGINE_LABELS ? ENGINE_LABELS[runtime as EngineKind] : runtime ?? 'Not reported';
}

/**
 * What a managed CLI run ran on, as the runner recorded it at spawn: the CLI version, the adapter
 * revision, the credential mode and the runtime account. The account is named by its label from
 * the owner's own redacted account list, read only when the record names one; an account deleted
 * since shows its opaque id. No path or credential is part of the record.
 */
export function AgentRunRecordSection({ record }: { record: AgentRunRecord }) {
  const connectionId = record.accountConnectionId ?? null;
  const accounts = useQuery({ ...bffQuery<RuntimeAccountList>(RUNTIME_ACCOUNTS_READ), enabled: connectionId !== null, retry: false });
  const account = connectionId ? accounts.data?.data?.accounts.find((candidate) => candidate.connectionId === connectionId) : undefined;
  const accountValue = connectionId === null
    ? 'None'
    : account
      ? `${account.displayLabel} (${AUTH_MODE_LABELS[account.authMode]})`
      : accounts.isPending ? connectionId : `${connectionId} (no longer in your runtime accounts)`;
  return (
    <Section title="Run record" id="agent-run-record" description="What this run ran on, recorded when it started.">
      <DetailList items={[
        { label: 'Engine', value: engineLabel(record.runtime) },
        { label: 'CLI version', value: record.cliVersion ?? 'Not reported', mono: Boolean(record.cliVersion) },
        { label: 'Adapter revision', value: record.adapterRevision === undefined ? 'Not reported' : String(record.adapterRevision) },
        { label: 'Credential mode', value: record.credentialMode ? CREDENTIAL_MODE_LABELS[record.credentialMode] : 'Not reported' },
        { label: 'Runtime account', value: accountValue, mono: connectionId !== null && !account }
      ]} />
    </Section>
  );
}
