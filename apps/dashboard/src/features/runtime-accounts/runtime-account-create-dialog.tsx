import { useForm, useWatch } from 'react-hook-form';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/select';
import { mutationErrorText, useBffMutation } from '@/lib/bff-mutation';
import type { ProviderCredential } from '../models/models-types';
import { Callout } from '../shared/callout';
import { FormDialog } from '../shared/form-dialog';
import {
  accountInput, CLI_LABELS, CLI_PROVIDERS, MANAGED_CLIS, RUNTIME_ACCOUNTS_READ, runtimeAccountsApi,
  type ManagedCli, type RuntimeAccount, type RuntimeAccountList
} from './runtime-accounts-model';

type Values = { mode: 'api-key' | 'native-subscription'; label: string; credentialId: string; runtime: string; runtimeKinds: string[] };

/**
 * Add a runtime account. An API-key account picks one of the owner's stored provider keys by id;
 * no key is typed or sent here, so a new key is added on the Models page first. A subscription
 * account is created signed out and is signed in from the list afterwards.
 */
export function RuntimeAccountCreateDialog({ open, onOpenChange, credentials, nativeSignIn, onCreated }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  credentials: readonly ProviderCredential[];
  nativeSignIn: RuntimeAccountList['nativeSignIn'];
  onCreated?: (account: RuntimeAccount) => void;
}) {
  const nativeClis = MANAGED_CLIS.filter((cli) => nativeSignIn[cli] === 'available');
  const defaults: Values = { mode: 'api-key', label: '', credentialId: '', runtime: nativeClis[0] ?? '', runtimeKinds: [] };
  const form = useForm<Values>({ defaultValues: defaults });
  const { errors, isDirty } = form.formState;
  const mode = useWatch({ control: form.control, name: 'mode' });
  const credentialId = useWatch({ control: form.control, name: 'credentialId' });
  const credential = credentials.find((entry) => entry.id === credentialId);
  // A key serves only the CLI whose provider it belongs to.
  const servable = MANAGED_CLIS.filter((cli) => credential === undefined || CLI_PROVIDERS[cli] === credential.provider);
  const usable = credentials.filter((entry) => entry.status === 'ACTIVE' && Object.values(CLI_PROVIDERS).includes(entry.provider));

  const mutation = useBffMutation<Values, RuntimeAccount>({
    mutationFn: async (values) => await runtimeAccountsApi.create(accountInput(values)),
    invalidate: [RUNTIME_ACCOUNTS_READ],
    successToast: (account) => (account.authMode === 'native-subscription' ? 'Account added. Sign it in from the list.' : 'Runtime account added.'),
    onSuccess: (account) => onCreated?.(account)
  });

  function setOpen(next: boolean) {
    if (!next) { form.reset(defaults); mutation.reset(); }
    onOpenChange(next);
  }

  const submit = form.handleSubmit(async (values) => {
    try { await mutation.mutateAsync(values); } catch { return; /* shown in the dialog */ }
    setOpen(false);
  });

  return (
    <FormDialog
      testId="runtime-account-create-dialog"
      open={open}
      onOpenChange={setOpen}
      title="Add runtime account"
      description="An account for a managed coding CLI. Agents run on a signed-in subscription account only when a launch names it."
      submitLabel="Add account"
      pendingLabel="Adding account…"
      pending={mutation.isPending}
      error={mutation.isError ? mutationErrorText(mutation.error) : undefined}
      dirty={isDirty}
      onSubmit={(event) => { void submit(event); }}
    >
      <Field label="Account type">
        <NativeSelect {...form.register('mode')}>
          <option value="api-key">Stored provider key</option>
          <option value="native-subscription" disabled={nativeClis.length === 0}>Subscription sign-in{nativeClis.length === 0 ? ' (not enabled)' : ''}</option>
        </NativeSelect>
      </Field>
      <Field label="Label" error={errors.label?.message} description="Shown in lists; never a secret.">
        <Input autoComplete="off" maxLength={100} {...form.register('label', { validate: (value) => (value.trim() ? true : 'Enter a label.') })} />
      </Field>
      {mode === 'api-key' ? (
        <>
          {usable.length === 0 ? (
            <Callout tone="warning" title="No usable provider key.">Add an OpenAI or Anthropic key on the Models page first. Keys are never entered here.</Callout>
          ) : null}
          <Field label="Provider key" error={errors.credentialId?.message} description="The stored key is referenced by id; it stays encrypted on the runner.">
            <NativeSelect {...form.register('credentialId', { validate: (value) => (value ? true : 'Choose a stored provider key.') })}>
              <option value="">Choose a key…</option>
              {usable.map((entry) => <option key={entry.id} value={entry.id}>{entry.label} ({entry.provider})</option>)}
            </NativeSelect>
          </Field>
          <fieldset className="grid gap-2">
            <legend className="text-sm font-medium">Serves</legend>
            {servable.map((cli) => (
              <label key={cli} className="flex items-center gap-2 text-sm">
                <input type="checkbox" value={cli} {...form.register('runtimeKinds')} />
                {CLI_LABELS[cli]}
              </label>
            ))}
          </fieldset>
        </>
      ) : (
        <>
          <Field label="CLI">
            <NativeSelect {...form.register('runtime')}>
              {nativeClis.map((cli: ManagedCli) => <option key={cli} value={cli}>{CLI_LABELS[cli]}</option>)}
            </NativeSelect>
          </Field>
          <Callout tone="warning" title="Owner opt-in exception.">
            The CLI keeps its own login in an isolated home on the runner, mounted only into this account&apos;s agent containers. Code those agents run can read it for the session&apos;s lifetime.
          </Callout>
        </>
      )}
    </FormDialog>
  );
}
