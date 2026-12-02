import { useQuery } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { DetailList } from '@/components/data/detail-list';
import { Section } from '@/components/data/section';
import { PageSkeleton } from '@/components/feedback/page-skeleton';
import { ActionButton, Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Field } from '@/components/ui/field';
import { SecretInput } from '@/components/ui/secret-input';
import { ConflictError } from '@/lib/api-client';
import { ClientValidationError, mutationErrorText } from '@/lib/bff-mutation';
import type { BffEnvelope } from '@/lib/bff-query';
import { Callout, StatusLine } from './settings-feedback';
import { integrationCredentialsRead, typesafeStatusRead, useTypesafeWrite } from './settings-queries';
import {
  readTypesafeCredential, readTypesafeStatus, TYPESAFE_KEY_MAX_LENGTH, type TypesafeCredential, typesafeRemoveRequest, typesafeSaveRequest
} from './typesafe-model';

const body = (value: unknown) => (value as BffEnvelope<unknown> | undefined)?.data;

const SAVE_CONFLICT = 'The TypeSafe key changed after you opened Settings. The panel now shows the current state; enter the key again.';
const REMOVE_CONFLICT = 'The TypeSafe key changed after you opened Settings. The panel now shows the current state; review it before removing the key.';
const NO_FENCE = 'The stored TypeSafe key could not be read completely, so it cannot be replaced or removed here. Reload the page and try again.';

/**
 * Save, replace and remove the key, with the classic page's bodies and fences. The key field
 * is uncontrolled, so the value lives only in the input until submit: it is cleared before
 * the request is sent, whatever the answer, so a failed save asks for it again and the value
 * never reaches React state, the query cache or browser storage.
 */
function TypesafeKeyForm({ credential, onStatus }: { credential: TypesafeCredential | undefined; onStatus: (message: string) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const saveButton = useRef<HTMLButtonElement>(null);
  const [removing, setRemoving] = useState(false);
  const write = useTypesafeWrite();

  async function save() {
    const field = input.current;
    const value = field?.value ?? '';
    if (field) field.value = '';
    if (value.trim() === '') {
      onStatus('Enter the TypeSafe API key to save.');
      field?.focus();
      throw new ClientValidationError('Enter the TypeSafe API key to save.');
    }
    const request = typesafeSaveRequest(credential, value);
    if (!request) {
      onStatus(NO_FENCE);
      throw new ClientValidationError(NO_FENCE);
    }
    onStatus('Saving…');
    try {
      await write.mutateAsync(request);
      onStatus(credential ? 'TypeSafe key replaced.' : 'TypeSafe key saved.');
    } catch (error) {
      onStatus(error instanceof ConflictError ? SAVE_CONFLICT : mutationErrorText(error));
      throw error;
    }
  }

  async function remove() {
    const request = credential ? typesafeRemoveRequest(credential) : undefined;
    if (!request) throw new ClientValidationError(NO_FENCE);
    await write.mutateAsync(request);
    onStatus('TypeSafe key removed.');
  }

  return (
    <form noValidate aria-label="TypeSafe API key" className="grid gap-3" onSubmit={(event) => { event.preventDefault(); saveButton.current?.click(); }}>
      <Field label={`${credential ? 'Replacement API key' : 'API key'} (write-only, never shown again)`}>
        <SecretInput ref={input} maxLength={TYPESAFE_KEY_MAX_LENGTH} className="max-w-md" />
      </Field>
      <div className="flex flex-wrap gap-2">
        <ActionButton ref={saveButton} data-testid="save-typesafe-key" pendingLabel="Saving…" onAction={save}>
          {credential ? 'Replace key' : 'Save key'}
        </ActionButton>
        {credential ? (
          <Button variant="destructive" aria-haspopup="dialog" data-testid="remove-typesafe-key" onClick={() => setRemoving(true)}>Remove key</Button>
        ) : null}
      </div>
      {credential ? (
        <ConfirmDialog
          open={removing}
          onOpenChange={setRemoving}
          title="Remove TypeSafe key?"
          description="Delete the stored TypeSafe API key. Skill suggestions and the Decision Plane stop calling TypeSafe for your account until you save a new key."
          target={credential.label ?? 'TypeSafe'}
          confirmLabel="Remove key"
          pendingLabel="Removing…"
          onConfirm={remove}
          onError={(error) => onStatus(error instanceof ConflictError ? REMOVE_CONFLICT : mutationErrorText(error))}
        />
      ) : null}
    </form>
  );
}

/**
 * The TypeSafe integration: the status facts, whether a key is stored, and the write-only key's
 * save, rotation and removal. Either read failing fails into the panel with the classic page's
 * wording, not the page, and withholds the key form: without the credential list the panel
 * cannot tell a first save from a rotation.
 */
export function TypesafeSection() {
  const status = useQuery(typesafeStatusRead());
  const credentials = useQuery(integrationCredentialsRead());
  const [message, setMessage] = useState('');
  const busy = status.isFetching || credentials.isFetching;

  let content;
  if (status.isPending || credentials.isPending) {
    content = <PageSkeleton label="Loading TypeSafe status" />;
  } else if (status.isError && status.data === undefined) {
    content = <Callout><p role="alert">TypeSafe status is unavailable: {mutationErrorText(status.error)}</p></Callout>;
  } else {
    const facts = readTypesafeStatus(body(status.data));
    const storageUnavailable = credentials.isError && credentials.data === undefined;
    const credential = storageUnavailable ? undefined : readTypesafeCredential(body(credentials.data));
    const configured = Boolean(credential) || facts.configured;
    content = (
      <>
        {storageUnavailable
          ? <Callout><p role="alert">TypeSafe key storage is unavailable: {mutationErrorText(credentials.error)}</p></Callout>
          : null}
        <DetailList items={[
          { label: 'API key', value: configured ? 'Configured' : 'Not configured' },
          { label: 'Egress', value: facts.enabled ? 'Enabled' : 'Off' },
          { label: 'Endpoint', value: facts.endpoint ?? '—', mono: true },
          { label: 'Model', value: facts.model ?? '—', mono: true },
          ...(credential?.activeVersion !== undefined ? [{ label: 'Key version', value: String(credential.activeVersion) }] : [])
        ]} />
        {facts.enabled ? null : (
          <Callout><p><strong>The operator turned TypeSafe egress off instance-wide</strong> with <span className="font-mono">TYPESAFE_EGRESS=off</span>. A stored key is kept, but nothing is sent until the operator removes that setting.</p></Callout>
        )}
        {storageUnavailable ? null : <TypesafeKeyForm credential={credential} onStatus={setMessage} />}
      </>
    );
  }

  return (
    <Section
      id="settings-typesafe"
      title="TypeSafe integration"
      description="Your TypeSafe API key enables skill suggestions and the optional Decision Plane. The key is write-only: it is encrypted by the runner and never shown again."
    >
      <div aria-busy={busy || undefined} className="grid gap-3">{content}</div>
      <StatusLine testId="typesafe-status" message={message} />
    </Section>
  );
}
