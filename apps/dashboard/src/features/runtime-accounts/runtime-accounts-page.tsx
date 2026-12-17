import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ExternalLinkIcon, UserRoundKeyIcon } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AsyncStatus } from '@/components/feedback/async-status';
import { EmptyState } from '@/components/feedback/empty-state';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { CopyButton } from '@/components/ui/copy-button';
import { DataTable } from '@/components/ui/data-table';
import { toast } from '@/components/ui/toast-store';
import { bffPrefix } from '@/lib/bff-mutation';
import { bffQuery, pollUntil, type BffEnvelope } from '@/lib/bff-query';
import { usePagePrimaryAction } from '@/lib/page-primary-action';
import { modelsApi } from '../models/models-api';
import { Callout } from '../shared/callout';
import { usePageData } from '../shared/feature-read';
import { formatTime } from '../shared/format';
import { reportActionError } from '../shared/report-error';
import { Section } from '../shared/section';
import { StatusBadge } from '../shared/status-badge';
import { RuntimeAccountCreateDialog } from './runtime-account-create-dialog';
import {
  AUTH_MODE_LABELS, CLI_LABELS, describeQuotaWindow, isSignInOpen, standingText, type AccountHealth, MANAGED_CLIS, RUNTIME_ACCOUNTS_READ, runtimeAccountsApi, safeVerificationUrl,
  signInFailureText, STATUS_LABELS, STATUS_TONES, type ManagedCli, type RuntimeAccount, type RuntimeAccountList, type SignIn
} from './runtime-accounts-model';

const SIGN_IN_POLL_MS = 3_000;
const AVAILABILITY_TEXT = { available: 'Sign-in available', disabled: 'Not enabled on this instance', unsupported: 'No headless sign-in in the pinned CLI yet' } as const;

/**
 * Watches one open sign-in. Only this panel polls, and only until the sign-in reaches a final
 * state; the code lives in the Query cache in memory and is cleared by the runner once finished.
 */
function SignInPanel({ initial, onSettled, onDismiss }: { initial: SignIn; onSettled: (signIn: SignIn) => void; onDismiss: () => void }) {
  const queryClient = useQueryClient();
  const read = useQuery({
    ...bffQuery<{ signIn: SignIn }>(runtimeAccountsApi.signInPath(initial.signInId)),
    initialData: { data: { signIn: initial } } as BffEnvelope<{ signIn: SignIn }>,
    refetchInterval: pollUntil<BffEnvelope<{ signIn: SignIn }>>(SIGN_IN_POLL_MS, (body) => !isSignInOpen(body?.data?.signIn)),
    // Never kept after the panel closes: a code has no use once the operator moved on.
    gcTime: 0
  });
  const signIn = read.data?.data?.signIn ?? initial;
  const url = safeVerificationUrl(signIn.verificationUrl);
  const [cancelling, setCancelling] = useState(false);
  const open = isSignInOpen(signIn);
  const settled = useRef(false);
  useEffect(() => {
    if (open || settled.current) return;
    settled.current = true;
    onSettled(signIn);
  }, [open, signIn, onSettled]);
  return (
    <Callout
      tone={signIn.state === 'failed' || signIn.state === 'expired' ? 'warning' : 'note'}
      title={signIn.state === 'starting' ? 'Starting the CLI sign-in…' : signIn.state === 'awaiting_user' ? 'Finish the sign-in in your browser.' : 'Sign-in ended.'}
      testId="runtime-account-sign-in"
    >
      {signIn.state === 'awaiting_user' && url && signIn.userCode ? (
        <span className="grid gap-2">
          <span>1. Open <a className="inline-flex items-center gap-1 underline" href={url} target="_blank" rel="noopener noreferrer">{url}<ExternalLinkIcon className="size-3" aria-hidden="true" /></a> and sign in to your {CLI_LABELS[signIn.runtime]} account.</span>
          <span className="flex flex-wrap items-center gap-2">2. Enter this one-time code: <code className="font-mono text-base" data-testid="runtime-account-user-code">{signIn.userCode}</code><CopyButton value={signIn.userCode} label="Copy code" /></span>
          <span className="text-muted-foreground">Expires {formatTime(signIn.expiresAt)}. Only continue if you started this sign-in here.</span>
        </span>
      ) : null}
      {signIn.state === 'failed' ? <span>{signInFailureText(signIn.failure)}</span> : null}
      {signIn.state === 'expired' ? <span>The code expired. Start the sign-in again.</span> : null}
      {open ? (
        <span className="mt-2 block">
          <Button size="sm" variant="outline" disabled={cancelling} onClick={() => {
            setCancelling(true);
            void runtimeAccountsApi.cancelSignIn(signIn)
              .then(async () => { await queryClient.invalidateQueries({ queryKey: bffPrefix(RUNTIME_ACCOUNTS_READ) }); })
              .catch((error: unknown) => { reportActionError('The sign-in could not be cancelled', error); })
              .finally(() => { setCancelling(false); });
          }}>Cancel sign-in</Button>
        </span>
      ) : (
        <span className="mt-2 block"><Button size="sm" variant="outline" onClick={onDismiss}>Dismiss</Button></span>
      )}
    </Callout>
  );
}

/**
 * Upstream health and quota per account (ADR 0016 section 5), as the runner reads it for you: the
 * standing a new agent would meet, the cooldown, your own provider circuit and every known quota
 * window. Read-only; nothing here resets a cooldown or a circuit.
 */
function AccountHealthSection({ accounts, health }: { accounts: RuntimeAccount[]; health: RuntimeAccountList['health'] }) {
  if (!health?.tracking) {
    return (
      <Callout title="Account health is not tracked on this instance" testId="runtime-account-health-untracked">
        Cooldowns, provider circuits and quota windows are recorded only while the instance owner enables runtime account
        admission (<code className="font-mono text-xs">AGENT_RUNTIME_ACCOUNT_ADMISSION_ENABLED</code>). Nothing is known, which does not mean healthy.
      </Callout>
    );
  }
  const byId = new Map(health.accounts.map((entry) => [entry.connectionId, entry]));
  const rows = accounts.flatMap((account) => {
    const entry = byId.get(account.connectionId);
    return entry ? [{ account, health: entry }] : [];
  });
  return (
    <Section title="Health and quota" description="What a new agent on each account would meet now. This is not a promise of admission.">
      <DataTable
        caption="Runtime account health"
        rows={rows}
        rowKey={(row) => row.account.connectionId}
        empty={<EmptyState icon={UserRoundKeyIcon} title="No accounts to report on." />}
        columns={[
          { id: 'label', header: 'Account', cell: (row) => <span className="font-medium">{row.account.displayLabel}</span> },
          {
            id: 'standing',
            header: 'Admission',
            cell: (row) => {
              const text = standingText(row.health.standing);
              return <span className="grid gap-1"><StatusBadge tone={text.tone}>{text.label}</StatusBadge><span className="text-xs text-muted-foreground">{text.detail}</span></span>;
            }
          },
          { id: 'cooldown', header: 'Cooldown', cell: (row) => <span className="whitespace-nowrap">{row.health.cooldownUntil === null ? 'None' : `Until ${formatTime(row.health.cooldownUntil)}`}</span> },
          { id: 'circuit', header: 'Provider circuit', cell: (row) => <CircuitCell circuit={row.health.circuit} /> },
          { id: 'quota', header: 'Quota windows', cell: (row) => <QuotaCell health={row.health} /> }
        ]}
      />
    </Section>
  );
}

function CircuitCell({ circuit }: { circuit: AccountHealth['circuit'] }) {
  if (circuit.state === 'open') {
    return <span className="grid gap-1"><StatusBadge tone="danger">Open</StatusBadge><span className="text-xs whitespace-nowrap">Until {formatTime(circuit.openUntil)}</span></span>;
  }
  return <span>{circuit.failures === 0 ? 'Closed' : `Closed, ${circuit.failures} recent provider failure${circuit.failures === 1 ? '' : 's'}`}</span>;
}

function QuotaCell({ health }: { health: AccountHealth }) {
  if (health.quota.length === 0) return <span className="text-muted-foreground">Unknown</span>;
  return (
    <ul className="grid gap-1" aria-label="Quota windows">
      {health.quota.map((window, index) => {
        const text = describeQuotaWindow(window);
        return (
          <li key={`${window.scope}-${window.model ?? ''}-${window.windowSeconds ?? 0}-${index}`} className="grid">
            <span>{text.title}: <strong>{text.usage}</strong></span>
            <span className="text-xs text-muted-foreground">{text.source}, observed {formatTime(window.observedAt)}{window.resetAt === null ? ', reset time unknown' : `, resets ${formatTime(window.resetAt)}`}</span>
          </li>
        );
      })}
    </ul>
  );
}

function RuntimeAccountsBody({ list, onCreate }: { list: RuntimeAccountList; onCreate: () => void }) {
  const queryClient = useQueryClient();
  const [revoking, setRevoking] = useState<RuntimeAccount | undefined>();
  const [deleting, setDeleting] = useState<RuntimeAccount | undefined>();
  const [starting, setStarting] = useState<string | undefined>();
  // The sign-in this page is watching, held in component state only.
  const [watching, setWatching] = useState<SignIn | undefined>(() => list.signIns.find((signIn) => isSignInOpen(signIn)));
  const refresh = useCallback(async () => { await queryClient.invalidateQueries({ queryKey: bffPrefix(RUNTIME_ACCOUNTS_READ) }); }, [queryClient]);
  const accounts = list.accounts;
  const onSignInSettled = useCallback((finished: SignIn) => {
    if (finished.state === 'succeeded') {
      toast({ title: 'Account signed in.', variant: 'success' });
      setWatching(undefined);
    }
    void refresh();
  }, [refresh]);

  async function signIn(account: RuntimeAccount) {
    setStarting(account.connectionId);
    try {
      const started = await runtimeAccountsApi.startSignIn(account);
      setWatching(started);
    } catch (error) {
      reportActionError('The sign-in could not start', error);
    } finally {
      setStarting(undefined);
    }
  }

  return (
    <>
      <Callout title="Native CLI sign-in on this instance">
        <span className="flex flex-wrap gap-x-4 gap-y-1">
          {MANAGED_CLIS.map((cli: ManagedCli) => <span key={cli}><strong>{CLI_LABELS[cli]}:</strong> {AVAILABILITY_TEXT[list.nativeSignIn[cli] ?? 'disabled']}</span>)}
        </span>
      </Callout>
      {watching ? (
        <SignInPanel
          key={watching.signInId}
          initial={watching}
          onSettled={onSignInSettled}
          onDismiss={() => setWatching(undefined)}
        />
      ) : null}
      <Section title="Runtime accounts" description={`${accounts.length} account${accounts.length === 1 ? '' : 's'}`}>
        <DataTable
          caption={`${accounts.length} runtime accounts`}
          rows={accounts}
          rowKey={(account) => account.connectionId}
          empty={<EmptyState icon={UserRoundKeyIcon} title="No runtime accounts yet." description="Add one to run Codex CLI or Claude Code on your own provider key or subscription." action={<Button size="sm" aria-haspopup="dialog" onClick={onCreate}>Add account</Button>} />}
          columns={[
            { id: 'label', header: 'Account', cell: (account) => <span className="font-medium">{account.displayLabel}</span> },
            { id: 'cli', header: 'CLI', cell: (account) => account.runtimeKinds.map((kind) => CLI_LABELS[kind as ManagedCli] ?? kind).join(', ') },
            { id: 'mode', header: 'Type', cell: (account) => AUTH_MODE_LABELS[account.authMode] ?? account.authMode },
            { id: 'status', header: 'Status', cell: (account) => <StatusBadge tone={STATUS_TONES[account.status] ?? 'neutral'}>{STATUS_LABELS[account.status] ?? 'Unknown'}</StatusBadge> },
            { id: 'verified', header: 'Last check', cell: (account) => <span className="whitespace-nowrap">{formatTime(account.lastVerifiedAt)}</span> },
            { id: 'id', header: 'Connection id', cell: (account) => <span className="flex items-center gap-1"><code className="font-mono text-xs">{account.connectionId}</code><CopyButton value={account.connectionId} label="Copy connection id" /></span> },
            {
              id: 'actions',
              header: <span className="sr-only">Actions</span>,
              cell: (account) => (
                <span className="flex flex-wrap justify-end gap-1">
                  {account.authMode === 'native-subscription' && account.status !== 'revoked' && account.status !== 'disabled'
                    && list.nativeSignIn[account.runtimeKinds[0] as ManagedCli] === 'available' ? (
                      <Button size="sm" variant="outline" disabled={starting !== undefined || watching !== undefined} aria-label={`Sign in ${account.displayLabel}`} onClick={() => { void signIn(account); }}>
                        {account.status === 'active' ? 'Sign in again' : 'Sign in'}
                      </Button>
                    ) : null}
                  {account.status !== 'revoked' ? (
                    <Button size="sm" variant="ghost" aria-haspopup="dialog" aria-label={`Revoke ${account.displayLabel}`} onClick={() => setRevoking(account)}>Revoke</Button>
                  ) : null}
                  <Button size="sm" variant="ghost" className="text-destructive" aria-haspopup="dialog" aria-label={`Delete ${account.displayLabel}`} onClick={() => setDeleting(account)}>Delete</Button>
                </span>
              )
            }
          ]}
        />
      </Section>
      {accounts.length > 0 ? <AccountHealthSection accounts={accounts} health={list.health} /> : null}
      <ConfirmDialog
        open={revoking !== undefined}
        onOpenChange={(open) => { if (!open) setRevoking(undefined); }}
        title="Revoke runtime account?"
        description="New agents can no longer use it, agents running on it are stopped, and a subscription login is removed from the runner. Revocation cannot be undone."
        target={revoking?.displayLabel ?? ''}
        confirmLabel="Revoke account"
        pendingLabel="Revoking…"
        onConfirm={async () => {
          if (!revoking) return;
          await runtimeAccountsApi.revoke(revoking);
          toast({ title: 'Runtime account revoked.', variant: 'success' });
          await refresh();
        }}
        onError={(error) => { reportActionError('The account could not be revoked', error); void refresh(); }}
      />
      <ConfirmDialog
        open={deleting !== undefined}
        onOpenChange={(open) => { if (!open) setDeleting(undefined); }}
        title="Delete runtime account?"
        description="The account record and any subscription login on the runner are removed. A stored provider key it used stays on the Models page."
        target={deleting?.displayLabel ?? ''}
        confirmLabel="Delete account"
        pendingLabel="Deleting…"
        onConfirm={async () => {
          if (!deleting) return;
          await runtimeAccountsApi.remove(deleting);
          toast({ title: 'Runtime account deleted.', variant: 'success' });
          await refresh();
        }}
        onError={(error) => { reportActionError('The account could not be deleted', error); void refresh(); }}
      />
    </>
  );
}

/**
 * Runtime accounts (ADR 0016 section 7): the accounts the managed Codex CLI and Claude Code
 * runtimes run on. Keys are chosen from the Models page's stored credentials; subscription
 * accounts are signed in through the CLI's own device-code flow, relayed by the runner.
 */
export function RuntimeAccountsPage() {
  const read = usePageData<RuntimeAccountList>('runtime-accounts');
  // Its own key: the Models page caches the same read in another shape.
  const credentials = useQuery({ queryKey: ['runtime-accounts', 'provider-credentials'], queryFn: modelsApi.credentials });
  const [createOpen, setCreateOpen] = useState(false);
  usePagePrimaryAction('runtime-accounts', { onSelect: useCallback(() => setCreateOpen(true), []) });
  return (
    <div className="grid gap-(--stack-gap)" data-testid="runtime-accounts-page">
      <AsyncStatus query={read} label="Runtime accounts">
        {(list) => <RuntimeAccountsBody list={{ ...list, signIns: list.signIns ?? [] }} onCreate={() => setCreateOpen(true)} />}
      </AsyncStatus>
      <RuntimeAccountCreateDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        credentials={credentials.data ?? []}
        nativeSignIn={read.data?.nativeSignIn ?? {}}
      />
    </div>
  );
}
