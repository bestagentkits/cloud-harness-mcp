import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { ManagedDialog } from '@/components/ui/managed-dialog';
import { type AutomationConnection, providerLabel, webhookUrl } from './automations-model';

export type SecretReveal = { connection: AutomationConnection; secret: string; rotated: boolean };

/** Where to paste the URL and secret, per provider. */
function Instructions({ connection }: { connection: AutomationConnection }) {
  const name = <strong>{connection.name}</strong>;
  switch (connection.provider) {
    case 'linear':
      return (
        <p>
          In Linear, a webhook made on the settings page signs with Linear&apos;s own secret. Either create the webhook for {name} through Linear&apos;s GraphQL API
          (<code>webhookCreate</code> with this URL as <code>url</code> and this secret as <code>secret</code>), or create it on the settings page and store the secret
          Linear shows with <strong>Rotate secret</strong>. Linear posts <code>application/json</code>.
        </p>
      );
    case 'jira':
      return <p>In Jira, as an admin, open <strong>Settings → System → WebHooks → Create a WebHook</strong> for {name}, paste this URL and this secret into its <strong>Secret</strong> field, and select the <strong>Issue updated</strong> event. Jira posts <code>application/json</code>.</p>;
    case 'custom':
      return <p>Your sender posts <code>application/json</code> to this URL for {name} with the <code>x-cloudharness-delivery</code>, <code>x-cloudharness-timestamp</code> and <code>x-cloudharness-signature</code> headers, signed with this secret.</p>;
    default:
      return <p>In GitHub, open the repository&apos;s <strong>Settings → Webhooks → Add webhook</strong> for {name}. Use content type <code>application/json</code> and select the <strong>Issues</strong> and/or <strong>Pull requests</strong> events.</p>;
  }
}

/**
 * The one-time reveal of a new or rotated signing secret (parity matrix section 8, same rule as
 * the API key, D3). The value lives only in the owner's `useOneTimeReveal` state: only "I saved
 * the secret" and Escape close the dialog (an outside click does not), and the owner clears it on
 * navigation, a link click, `pagehide` and session end. A failed copy says so and leaves the
 * value selectable, as the classic page did.
 */
export function SecretRevealDialog({ reveal, origin, onDismiss }: { reveal: SecretReveal | undefined; origin: string; onDismiss: () => void }) {
  const [status, setStatus] = useState('');
  function dismiss() { setStatus(''); onDismiss(); }
  async function copy(value: string, label: string) {
    try {
      await navigator.clipboard.writeText(value);
      setStatus(`${label} copied.`);
    } catch {
      setStatus(`${label} could not be copied. Select it and copy it manually.`);
    }
  }
  const connection = reveal?.connection;
  const url = connection ? webhookUrl(origin, connection.webhookPath) : '';
  return (
    <ManagedDialog
      open={reveal !== undefined}
      onOpenChange={(open) => { if (!open) dismiss(); }}
      guard={{ reveal: true }}
      contentProps={{ onEscapeKeyDown: () => dismiss(), className: 'sm:max-w-xl', 'data-testid': 'automation-secret-reveal' } as never}
    >
      <DialogHeader>
        <DialogTitle>{reveal?.rotated ? 'Copy the new signing secret now' : 'Copy the webhook secret now'}</DialogTitle>
        <DialogDescription>
          This secret is shown once. It cannot be recovered after you dismiss this dialog or leave the page.{' '}
          {reveal?.rotated ? `The previous secret no longer verifies deliveries, so update the ${providerLabel(connection?.provider)} webhook now.` : 'Rotate the secret if you lose it.'}
        </DialogDescription>
      </DialogHeader>
      {connection ? <div className="text-sm text-muted-foreground"><Instructions connection={connection} /></div> : null}
      <Field label="Payload URL">
        <Input readOnly value={url} className="font-mono text-xs" onFocus={(event) => event.currentTarget.select()} />
      </Field>
      <div className="flex justify-end"><Button size="sm" variant="outline" onClick={() => { void copy(url, 'Webhook URL'); }}>Copy URL</Button></div>
      <Field label="Secret">
        <Input readOnly value={reveal?.secret ?? ''} className="font-mono text-xs" autoComplete="off" spellCheck={false} data-reveal="automation-secret" onFocus={(event) => event.currentTarget.select()} />
      </Field>
      <p role="status" aria-live="polite" className="min-h-5 text-sm text-muted-foreground">{status}</p>
      <DialogFooter>
        <Button variant="outline" onClick={dismiss}>I saved the secret</Button>
        <Button autoFocus onClick={() => { if (reveal) void copy(reveal.secret, 'Secret'); }}>Copy secret</Button>
      </DialogFooter>
    </ManagedDialog>
  );
}
