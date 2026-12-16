import { type FieldPath, useForm, useWatch } from 'react-hook-form';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { SecretInput } from '@/components/ui/secret-input';
import { NativeSelect } from '@/components/ui/select';
import { mutationErrorText, useBffMutation } from '@/lib/bff-mutation';
import { FormDialog } from '../shared/form-dialog';
import { AUTOMATION_READS, automationsApi } from './automations-api';
import {
  CONNECTION_DEFAULTS, type ConnectionFormValues, connectionInput, type CredentialsFormValues, credentialsInput, rotateSigningSecret
} from './automations-forms';
import { type AutomationConnection, PROVIDERS } from './automations-model';

const SECRET_HELP = 'Stored sealed in the runner and never shown again.';
const SIGNING_SECRET_HELP = 'Optional. Paste the secret Linear shows for a webhook created on its settings page; it is stored sealed and never shown again, and no secret is generated. Leave empty to get a generated secret to paste into Linear.';
const INVALIDATE = [AUTOMATION_READS.connections, AUTOMATION_READS.health];

/** What a create or rotate produced: a generated secret to reveal once, or none for a supplied Linear secret. */
export type SecretOutcome = { connection: AutomationConnection; secret: string | undefined };

/**
 * New connection. Only the chosen provider's fields are rendered and read, so a credential typed
 * for another provider never submits. Write-only fields are cleared as soon as the request is
 * sent; the generated secret goes to `onCreated` once (never into this form or a cache).
 */
export function ConnectionCreateDialog({ open, onOpenChange, onCreated }: { open: boolean; onOpenChange: (open: boolean) => void; onCreated: (outcome: SecretOutcome) => void }) {
  const form = useForm<ConnectionFormValues>({ defaultValues: CONNECTION_DEFAULTS });
  const { errors, isDirty } = form.formState;
  const provider = useWatch({ control: form.control, name: 'provider' });
  const mutation = useBffMutation<{ body: Record<string, unknown>; onSecret: (secret: string) => void }, AutomationConnection>({
    mutationFn: ({ body, onSecret }) => automationsApi.createConnection(body, onSecret),
    invalidate: INVALIDATE
  });

  function clearWriteOnly() {
    for (const field of ['apiKey', 'signingSecret', 'apiToken'] as const) form.setValue(field, '');
  }
  function setOpen(next: boolean) {
    if (!next) { form.reset(CONNECTION_DEFAULTS); mutation.reset(); }
    onOpenChange(next);
  }

  const submit = form.handleSubmit(async (values) => {
    form.clearErrors();
    const built = connectionInput(values);
    const entries = Object.entries(built.errors) as Array<[FieldPath<ConnectionFormValues>, string]>;
    if (entries.length || !built.body) {
      entries.forEach(([name, message], index) => form.setError(name, { message }, { shouldFocus: index === 0 }));
      return;
    }
    // Credentials are write-only: they leave the form as soon as they are sent.
    clearWriteOnly();
    let secret: string | undefined;
    let connection: AutomationConnection;
    try {
      connection = await mutation.mutateAsync({ body: built.body, onSecret: (value) => { secret = value; } });
    } catch { return; /* shown in the dialog */ }
    setOpen(false);
    const outcome = { connection, secret };
    secret = undefined;
    // The form dialog closes first, so two modal dialogs never compete for focus.
    setTimeout(() => onCreated(outcome), 0);
  });

  return (
    <FormDialog
      testId="automation-connection-dialog"
      open={open}
      onOpenChange={setOpen}
      title="New connection"
      description="A generated signing secret is shown once after the connection is created and cannot be recovered."
      submitLabel="Create connection"
      pendingLabel="Creating…"
      pending={mutation.isPending}
      error={mutation.isError ? mutationErrorText(mutation.error) : undefined}
      dirty={isDirty}
      onSubmit={(event) => { void submit(event); }}
    >
      <Field label="Connection name" error={errors.name?.message}><Input autoComplete="off" maxLength={100} placeholder="acme GitHub" {...form.register('name')} /></Field>
      <Field label="Provider" error={errors.provider?.message}>
        <NativeSelect {...form.register('provider')}>{PROVIDERS.map(([id, label]) => <option key={id} value={id}>{label}</option>)}</NativeSelect>
      </Field>
      {provider === 'linear' ? (
        <fieldset className="grid gap-3 rounded-lg border p-3">
          <legend className="px-1 text-sm font-semibold">Linear</legend>
          <Field label="Linear signing secret" optional error={errors.signingSecret?.message} description={SIGNING_SECRET_HELP}>
            <SecretInput maxLength={256} {...form.register('signingSecret')} />
          </Field>
          <Field label="API key" optional error={errors.apiKey?.message} description={`Only used to post the agent's answer back as a comment. ${SECRET_HELP}`}>
            <SecretInput maxLength={1024} {...form.register('apiKey')} />
          </Field>
        </fieldset>
      ) : null}
      {provider === 'jira' ? (
        <fieldset className="grid gap-3 rounded-lg border p-3">
          <legend className="px-1 text-sm font-semibold">Jira</legend>
          <Field label="Site URL" error={errors.baseUrl?.message}><Input type="url" autoComplete="off" spellCheck={false} maxLength={300} placeholder="https://example.atlassian.net" {...form.register('baseUrl')} /></Field>
          <Field label="Account email" optional error={errors.email?.message}><Input type="email" autoComplete="off" spellCheck={false} maxLength={254} {...form.register('email')} /></Field>
          <Field label="API token" optional error={errors.apiToken?.message} description={`Set with the account email to post answers back as comments. ${SECRET_HELP}`}>
            <SecretInput maxLength={1024} {...form.register('apiToken')} />
          </Field>
        </fieldset>
      ) : null}
    </FormDialog>
  );
}

/**
 * Rotate a connection's signing secret, fenced on the generation the card showed. The current
 * secret stops verifying at once. A Linear connection may store the secret Linear issued instead
 * (write-only, cleared as soon as it is sent); otherwise a new secret is generated and revealed once.
 */
export function RotateSecretDialog({ connection, onOpenChange, onRotated }: { connection: AutomationConnection | undefined; onOpenChange: (open: boolean) => void; onRotated: (outcome: SecretOutcome) => void }) {
  const form = useForm<{ signingSecret: string }>({ defaultValues: { signingSecret: '' } });
  const mutation = useBffMutation<{ target: AutomationConnection; signingSecret: string | undefined; onSecret: (secret: string) => void }, AutomationConnection>({
    mutationFn: ({ target, signingSecret, onSecret }) => automationsApi.rotateSecret(target, signingSecret, onSecret),
    invalidate: INVALIDATE
  });
  function setOpen(next: boolean) {
    if (!next) { form.reset({ signingSecret: '' }); mutation.reset(); }
    onOpenChange(next);
  }
  const submit = form.handleSubmit(async ({ signingSecret: raw }) => {
    if (!connection) return;
    form.clearErrors();
    const supplied = connection.provider === 'linear' ? rotateSigningSecret(raw) : {};
    if (supplied.error) { form.setError('signingSecret', { message: supplied.error }, { shouldFocus: true }); return; }
    form.setValue('signingSecret', '');
    let secret: string | undefined;
    let rotated: AutomationConnection;
    try {
      rotated = await mutation.mutateAsync({ target: connection, signingSecret: supplied.signingSecret, onSecret: (value) => { secret = value; } });
    } catch { return; /* shown in the dialog; a 409 refetches the connections */ }
    setOpen(false);
    const outcome = { connection: rotated, secret };
    secret = undefined;
    setTimeout(() => onRotated(outcome), 0);
  });
  return (
    <FormDialog
      testId="automation-rotate-dialog"
      open={connection !== undefined}
      onOpenChange={setOpen}
      title="Rotate signing secret?"
      description={connection?.provider === 'linear'
        ? 'The current secret stops verifying deliveries immediately. Paste the secret Linear issued below to store it; nothing is shown. Leave it empty and a new generated secret is shown once; update the Linear webhook with it.'
        : 'The current secret stops verifying deliveries immediately. A new generated secret is shown once; update the provider\'s webhook with it.'}
      submitLabel="Rotate secret"
      pendingLabel="Rotating…"
      pending={mutation.isPending}
      error={mutation.isError ? mutationErrorText(mutation.error) : undefined}
      onSubmit={(event) => { void submit(event); }}
    >
      <p className="rounded-md bg-muted px-2 py-1 font-mono text-xs break-all">{connection?.name}</p>
      {connection?.provider === 'linear' ? (
        <Field label="Linear signing secret" optional error={form.formState.errors.signingSecret?.message} description={SIGNING_SECRET_HELP}>
          <SecretInput maxLength={256} {...form.register('signingSecret')} />
        </Field>
      ) : null}
    </FormDialog>
  );
}

/**
 * Replace a Linear or Jira connection's outbound credential. The inputs are write-only: they
 * start empty, nothing stored is ever shown, and they are cleared as soon as the form is sent.
 */
export function CredentialsDialog({ connection, onOpenChange }: { connection: AutomationConnection | undefined; onOpenChange: (open: boolean) => void }) {
  const defaults: CredentialsFormValues = { apiKey: '', email: '', apiToken: '' };
  const form = useForm<CredentialsFormValues>({ defaultValues: defaults });
  const { errors } = form.formState;
  const jira = connection?.provider === 'jira';
  const mutation = useBffMutation<{ target: AutomationConnection; fields: Record<string, string> }>({
    mutationFn: ({ target, fields }) => automationsApi.updateConnection(target, fields),
    invalidate: INVALIDATE,
    successToast: 'Outbound credentials saved. They are not shown again.'
  });
  function setOpen(next: boolean) {
    if (!next) { form.reset(defaults); mutation.reset(); }
    onOpenChange(next);
  }
  const submit = form.handleSubmit(async (values) => {
    if (!connection) return;
    form.clearErrors();
    const built = credentialsInput(values, connection.provider);
    const entries = Object.entries(built.errors).filter(([name]) => name !== 'provider') as Array<[FieldPath<CredentialsFormValues>, string]>;
    if (entries.length || !built.body) {
      entries.forEach(([name, message], index) => form.setError(name, { message }, { shouldFocus: index === 0 }));
      return;
    }
    form.setValue('apiKey', '');
    form.setValue('apiToken', '');
    try { await mutation.mutateAsync({ target: connection, fields: built.body }); } catch { return; }
    setOpen(false);
  });
  return (
    <FormDialog
      testId="automation-credentials-dialog"
      open={connection !== undefined}
      onOpenChange={setOpen}
      title="Outbound credentials"
      description={`Used only to post the agent's answer back as a comment on ${connection?.name ?? 'this connection'}'s ${jira ? 'Jira site' : 'Linear workspace'}.`}
      submitLabel="Save credentials"
      pendingLabel="Saving…"
      pending={mutation.isPending}
      error={mutation.isError ? mutationErrorText(mutation.error) : undefined}
      onSubmit={(event) => { void submit(event); }}
    >
      {jira ? (
        <>
          <Field label="Account email" error={errors.email?.message}><Input type="email" autoComplete="off" spellCheck={false} maxLength={254} {...form.register('email')} /></Field>
          <Field label="API token" error={errors.apiToken?.message} description={`Replaces the stored credential. ${SECRET_HELP}`}><SecretInput maxLength={1024} {...form.register('apiToken')} /></Field>
        </>
      ) : (
        <Field label="API key" error={errors.apiKey?.message} description={`Replaces the stored credential. ${SECRET_HELP}`}><SecretInput maxLength={1024} {...form.register('apiKey')} /></Field>
      )}
    </FormDialog>
  );
}
