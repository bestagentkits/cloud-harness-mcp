import { useState } from 'react';
import { type FieldPath, useForm } from 'react-hook-form';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/select';
import { ClientValidationError, mutationErrorText, useBffMutation } from '@/lib/bff-mutation';
import { FormDialog } from '../shared/form-dialog';
import { StatusBadge } from '../shared/status-badge';
import { automationsApi } from './automations-api';
import { type PreviewFormValues, previewFormValues, previewSample } from './automations-forms';
import { type AutomationRule, GITHUB_EVENTS, matchProvider, PROVIDER_EVENT_TYPES, SENDER_TYPES, STATE_TRIGGERS } from './automations-model';

/**
 * "Test event": checks a sample delivery against one saved rule without starting anything. GitHub
 * keeps its original sample shape; every other provider sends the normalized sample. The verdict
 * is the runner's answer, shown as text.
 */
export function RulePreviewDialog({ open, onOpenChange, rule }: { open: boolean; onOpenChange: (open: boolean) => void; rule: AutomationRule }) {
  const provider = matchProvider(rule.match);
  const form = useForm<PreviewFormValues>({ defaultValues: previewFormValues(rule) });
  const { errors } = form.formState;
  const [verdict, setVerdict] = useState<{ matched: boolean; reason: string } | undefined>();
  const mutation = useBffMutation<Record<string, unknown>, { matched: boolean; reason: string }>({ mutationFn: (sample) => automationsApi.previewRule(rule, sample) });

  function setOpen(next: boolean) {
    if (!next) { form.reset(previewFormValues(rule)); mutation.reset(); setVerdict(undefined); }
    onOpenChange(next);
  }

  const submit = form.handleSubmit(async (values) => {
    form.clearErrors();
    setVerdict(undefined);
    const built = previewSample(values, provider);
    const entries = Object.entries(built.errors) as Array<[FieldPath<PreviewFormValues>, string]>;
    if (entries.length || !built.body) {
      entries.forEach(([name, message], index) => form.setError(name, { message }, { shouldFocus: index === 0 }));
      return;
    }
    try { setVerdict(await mutation.mutateAsync(built.body)); } catch { /* shown in the dialog */ }
  });

  const register = form.register;
  const stateTrigger = STATE_TRIGGERS[provider];
  const scopeLabel = provider === 'jira' ? 'Project key' : provider === 'custom' ? 'Event name' : 'Team key';
  return (
    <FormDialog
      testId="automation-preview-dialog"
      open={open}
      onOpenChange={setOpen}
      title="Test event"
      description={`Check whether a sample delivery would match "${rule.name}". Nothing is started.`}
      submitLabel="Test event"
      pendingLabel="Testing…"
      pending={mutation.isPending}
      error={mutation.isError && !(mutation.error instanceof ClientValidationError) ? mutationErrorText(mutation.error) : undefined}
      onSubmit={(event) => { void submit(event); }}
    >
      {provider === 'github' ? (
        <>
          <Field label="Event"><NativeSelect {...register('event')}>{GITHUB_EVENTS.map(([id, label]) => <option key={id} value={id}>{label}</option>)}</NativeSelect></Field>
          <Field label="Repository" error={errors.repository?.message}><Input autoComplete="off" spellCheck={false} {...register('repository')} /></Field>
          <Field label="Added label" error={errors.label?.message}><Input autoComplete="off" maxLength={100} {...register('label')} /></Field>
          <Field label="Sender login" error={errors.senderLogin?.message}><Input autoComplete="off" spellCheck={false} maxLength={45} placeholder="octocat" {...register('senderLogin')} /></Field>
          <Field label="Sender type"><NativeSelect {...register('senderType')}>{SENDER_TYPES.map((type) => <option key={type} value={type}>{type}</option>)}</NativeSelect></Field>
        </>
      ) : (
        <>
          <Field label="Event type" error={errors.eventType?.message}>
            <NativeSelect {...register('eventType')}>{PROVIDER_EVENT_TYPES[provider].map((type) => <option key={type} value={type}>{type}</option>)}</NativeSelect>
          </Field>
          <Field label={scopeLabel} error={errors.scope?.message}><Input autoComplete="off" spellCheck={false} maxLength={200} {...register('scope')} /></Field>
          <Field label={provider === 'custom' ? 'Label' : 'Added label'} optional error={errors.label?.message}><Input autoComplete="off" maxLength={100} {...register('label')} /></Field>
          {stateTrigger ? (
            <>
              <Field label="From state" optional error={errors.fromState?.message}><Input autoComplete="off" maxLength={100} {...register('fromState')} /></Field>
              <Field label="To state" optional error={errors.toState?.message} description="Used by state and status events."><Input autoComplete="off" maxLength={100} {...register('toState')} /></Field>
            </>
          ) : null}
          <Field label="Actor" error={errors.actorLogin?.message}><Input autoComplete="off" spellCheck={false} maxLength={254} placeholder="user id or email" {...register('actorLogin')} /></Field>
          <label className="flex items-start gap-2 text-sm"><input type="checkbox" className="mt-0.5 size-4 accent-primary" {...register('actorIsBot')} /><span>The actor is a bot or integration</span></label>
        </>
      )}
      <div aria-live="polite" data-testid="automation-preview-result">
        {verdict ? (
          <p className="flex flex-wrap items-center gap-2 text-sm">
            <StatusBadge tone={verdict.matched ? 'success' : 'danger'}>{verdict.matched ? 'Would match' : 'Would not match'}</StatusBadge>
            <span className="break-words">{verdict.reason}</span>
          </p>
        ) : null}
      </div>
    </FormDialog>
  );
}
