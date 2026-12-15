import { useQueryClient } from '@tanstack/react-query';
import { type ReactNode, useState } from 'react';
import { type FieldPath, useForm, type UseFormRegisterReturn, useWatch } from 'react-hook-form';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { ConflictError } from '@/lib/api-client';
import { ClientValidationError, mutationErrorText, useBffMutation } from '@/lib/bff-mutation';
import { FormDialog } from '../shared/form-dialog';
import { AUTOMATION_READS, automationQueries, automationsApi } from './automations-api';
import { type RuleFormValues, ruleFormValues, ruleInput, ruleUpdateInput } from './automations-forms';
import {
  type AutomationConnection, type AutomationProvider, type AutomationRule, GITHUB_EVENTS, matchProvider, providerLabel, PROXY_OPERATIONS, STATE_TRIGGERS
} from './automations-model';

export type ModelProfileOption = { id: string; displayName?: string; status?: string };

function CheckRow({ registration, value, children }: { registration: UseFormRegisterReturn; value?: string; children: ReactNode }) {
  return (
    <label className="flex items-start gap-2 text-sm">
      <input type="checkbox" value={value} className="mt-0.5 size-4 accent-primary" {...registration} />
      <span>{children}</span>
    </label>
  );
}

function Fieldset({ legend, children, description }: { legend: string; children: ReactNode; description?: ReactNode }) {
  return (
    <fieldset className="grid gap-3 rounded-lg border p-3">
      <legend className="px-1 text-sm font-semibold">{legend}</legend>
      {description ? <p className="text-xs text-muted-foreground">{description}</p> : null}
      {children}
    </fieldset>
  );
}

/**
 * Create or edit one rule. `rule` is the snapshot taken when the dialog opened (callers remount
 * per open), so an update is fenced on the generation the operator reviewed; after a 409 the
 * latest rule replaces the snapshot and re-seeds the form for review. An edit cannot move a rule
 * to another connection. A new rule's match fields follow the chosen connection's provider.
 */
export function RuleDialog({ open, onOpenChange, rule: opened, connections, profiles }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  rule: AutomationRule | undefined;
  connections: readonly AutomationConnection[];
  profiles: readonly ModelProfileOption[];
}) {
  const queryClient = useQueryClient();
  const [rule, setRule] = useState(opened);
  const editing = rule !== undefined;
  const form = useForm<RuleFormValues>({ defaultValues: ruleFormValues(opened, connections[0]?.id) });
  const { errors, isDirty } = form.formState;
  const [connectionId, trigger] = useWatch({ control: form.control, name: ['connectionId', 'trigger'] });
  const provider: AutomationProvider = rule ? matchProvider(rule.match) : connections.find((connection) => connection.id === connectionId)?.provider ?? 'github';
  const mutation = useBffMutation<RuleFormValues>({
    mutationFn: async (values) => {
      const built = ruleInput(values, provider);
      if (!built.body) throw new ClientValidationError('Correct the highlighted fields.');
      return rule ? automationsApi.updateRule(rule.id, ruleUpdateInput(rule, built.body)) : automationsApi.createRule(built.body);
    },
    invalidate: [AUTOMATION_READS.rules],
    successToast: editing ? 'Rule saved.' : 'Rule created.'
  });

  function setOpen(next: boolean) {
    if (!next) { form.reset(); mutation.reset(); }
    onOpenChange(next);
  }

  const submit = form.handleSubmit(async (submitted) => {
    form.clearErrors();
    // A disabled select is not submitted, so an edit supplies the rule's own connection.
    const values = rule ? { ...submitted, connectionId: rule.connectionId } : submitted;
    const { errors: problems } = ruleInput(values, provider);
    const entries = Object.entries(problems) as Array<[FieldPath<RuleFormValues>, string]>;
    if (entries.length) {
      entries.forEach(([name, message], index) => form.setError(name, { message }, { shouldFocus: index === 0 }));
      return;
    }
    try {
      await mutation.mutateAsync(values);
      setOpen(false);
    } catch (error) {
      if (error instanceof ConflictError && rule) {
        try {
          const latest = (await queryClient.fetchQuery(automationQueries.rules())).data.rules?.find((entry) => entry.id === rule.id);
          if (latest) { setRule(latest); form.reset(ruleFormValues(latest)); }
        } catch { /* the conflict message stands */ }
      }
    }
  });

  const register = form.register;
  const missingProfile = rule?.action.profileId && !profiles.some((profile) => profile.id === rule.action.profileId) ? rule.action.profileId : undefined;
  const stateTrigger = STATE_TRIGGERS[provider];
  const jira = provider === 'jira';
  const actorFields = provider === 'custom' ? null : (
    <>
      <CheckRow registration={register('ignoreBots')}>
        {provider === 'github' ? 'Ignore bot senders (this harness\'s own GitHub App is always ignored when its slug is configured)' : 'Ignore bot and integration actors'}
      </CheckRow>
      <Field label="Allowed actors" optional error={errors.actorAllowlist?.message}
        description={provider === 'github' ? 'Comma-separated GitHub logins. Leave empty to let anyone who can label trigger the rule.' : `Comma-separated ${jira ? 'Jira account ids' : 'Linear user ids or emails'}; display names never match. Leave empty to let anyone trigger the rule.`}>
        <Input autoComplete="off" spellCheck={false} maxLength={13_000} placeholder={provider === 'github' ? 'octocat, hubot' : jira ? 'account id' : 'user id or email'} {...register('actorAllowlist')} />
      </Field>
    </>
  );
  const checkout = provider === 'github' ? null : (
    <Field label="Repository to check out" error={errors.checkoutRepository?.message} description={`The GitHub owner/name the workspace opens. ${providerLabel(provider)} events never choose a repository.`}>
      <Input autoComplete="off" spellCheck={false} maxLength={140} placeholder="owner/name" {...register('checkoutRepository')} />
    </Field>
  );

  return (
    <FormDialog
      testId="automation-rule-dialog"
      wide
      open={open}
      onOpenChange={setOpen}
      title={editing ? 'Edit rule' : 'New rule'}
      description="A matching delivery opens a workspace and runs one agent with these instructions."
      submitLabel={editing ? 'Save rule' : 'Create rule'}
      pendingLabel="Saving…"
      pending={mutation.isPending}
      error={mutation.isError ? mutationErrorText(mutation.error) : undefined}
      dirty={isDirty}
      onSubmit={(event) => { void submit(event); }}
    >
      <Field label="Rule name" error={errors.name?.message}>
        <Input autoComplete="off" maxLength={100} {...register('name')} />
      </Field>
      <Field label="Connection" error={errors.connectionId?.message} description={editing ? 'A rule stays on the connection it was created for.' : undefined}>
        <NativeSelect disabled={editing} {...register('connectionId')}>
          {connections.map((connection) => (
            <option key={connection.id} value={connection.id}>{connection.name} · {providerLabel(connection.provider)}{connection.enabled ? '' : ' (disabled)'}</option>
          ))}
        </NativeSelect>
      </Field>
      <Fieldset legend="When">
        {provider === 'github' ? (
          <>
            <Field label="Repository" error={errors.repository?.message} description="Exact GitHub owner/name, without .git.">
              <Input autoComplete="off" spellCheck={false} maxLength={140} placeholder="owner/name" {...register('repository')} />
            </Field>
            <div role="group" aria-label="Events" className="grid gap-1">
              {GITHUB_EVENTS.map(([id, label]) => <CheckRow key={id} value={id} registration={register('events')}>{label} <code className="font-mono text-xs">{id}</code></CheckRow>)}
              {errors.events ? <p role="alert" className="text-xs text-destructive">{errors.events.message}</p> : null}
            </div>
            <Field label="Added label" error={errors.label?.message}><Input autoComplete="off" maxLength={100} {...register('label')} /></Field>
          </>
        ) : provider === 'custom' ? (
          <>
            <Field label="Event name" error={errors.event?.message} description="Exact event field of the signed payload: letters, digits and . _ : -.">
              <Input autoComplete="off" spellCheck={false} maxLength={64} placeholder="deploy.finished" {...register('event')} />
            </Field>
            <Field label="Label" optional error={errors.label?.message} description="When set, the event must also carry this label."><Input autoComplete="off" maxLength={100} {...register('label')} /></Field>
          </>
        ) : (
          <>
            {jira ? (
              <Field label="Project key" error={errors.projectKey?.message} description="The ENG of ENG-123."><Input autoComplete="off" spellCheck={false} maxLength={20} placeholder="ENG" {...register('projectKey')} /></Field>
            ) : (
              <Field label="Team key" optional error={errors.teamKey?.message} description="The ENG of ENG-123. Leave empty to match every team the webhook covers."><Input autoComplete="off" spellCheck={false} maxLength={16} placeholder="ENG" {...register('teamKey')} /></Field>
            )}
            <Field label="Trigger">
              <NativeSelect {...register('trigger')}>
                <option value="label_added">Label added</option>
                {stateTrigger ? <option value={stateTrigger[0]}>{stateTrigger[1]}</option> : null}
              </NativeSelect>
            </Field>
            {trigger === 'label_added'
              ? <Field label="Added label" error={errors.label?.message}><Input autoComplete="off" maxLength={100} {...register('label')} /></Field>
              : <Field label={jira ? 'Status' : 'Workflow state'} optional error={errors.toState?.message} description={`Leave empty to match any ${jira ? 'status' : 'state'}.`}><Input autoComplete="off" maxLength={100} {...register('toState')} /></Field>}
          </>
        )}
        {actorFields}
        {checkout}
      </Fieldset>
      <Fieldset legend="Then">
        <Field label="Branch or tag" optional error={errors.ref?.message}><Input autoComplete="off" spellCheck={false} maxLength={200} placeholder="Default branch" {...register('ref')} /></Field>
        <Field label="Model profile" error={errors.profileId?.message}>
          <NativeSelect {...register('profileId')}>
            <option value="">Choose a profile</option>
            {missingProfile ? <option value={missingProfile}>{missingProfile} (not found)</option> : null}
            {profiles.map((profile) => (
              <option key={profile.id} value={profile.id}>{profile.displayName ?? profile.id} ({profile.id}){profile.status && profile.status !== 'ACTIVE' ? ` - ${profile.status.toLowerCase()}` : ''}</option>
            ))}
          </NativeSelect>
        </Field>
        <Field label="Instructions" error={errors.instructions?.message} description="The agent also receives the source issue, pull request or ticket title and body as untrusted context.">
          <Textarea rows={5} maxLength={16_000} {...register('instructions')} />
        </Field>
        <div role="group" aria-label="Allowed operations" className="grid gap-1">
          {PROXY_OPERATIONS.map((operation) => <CheckRow key={operation} value={operation} registration={register('proxyOperations')}><code className="font-mono text-xs">{operation}</code></CheckRow>)}
          {errors.proxyOperations ? <p role="alert" className="text-xs text-destructive">{errors.proxyOperations.message}</p> : null}
        </div>
        <CheckRow registration={register('publishComment')}>Post the agent&apos;s answer as one comment on the source issue, pull request or ticket</CheckRow>
        <p className="text-xs text-muted-foreground">Linear and Jira comments need the connection&apos;s outbound credential.</p>
      </Fieldset>
      {provider === 'github' ? (
        <Fieldset legend="Coding (optional)" description="Fill all three to let the agent change code. The project's execution policy decides every action, the allowed operations above are replaced by the coding tool set, and the runner opens a pull request on an agent/ branch after the verify command passes. It never merges. Needs AGENT_CODING_ENABLED=true on the runner.">
          <Field label="Policy project" error={errors.codingProjectId?.message}><Input autoComplete="off" spellCheck={false} maxLength={84} placeholder="prj_…" {...register('codingProjectId')} /></Field>
          <Field label="Verify command" error={errors.codingVerifyCommand?.message} description="Plain space-separated words without shell syntax. It must pass before anything is committed.">
            <Input autoComplete="off" spellCheck={false} maxLength={512} placeholder="npm test" {...register('codingVerifyCommand')} />
          </Field>
          <Field label="Pull request base branch" error={errors.codingBaseBranch?.message}><Input autoComplete="off" spellCheck={false} maxLength={200} placeholder="main" {...register('codingBaseBranch')} /></Field>
        </Fieldset>
      ) : null}
      <Fieldset legend="Limits">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Time limit (seconds)" error={errors.ttlSeconds?.message}><Input type="number" inputMode="numeric" min={60} max={7200} {...register('ttlSeconds')} /></Field>
          <Field label="Max input tokens" error={errors.maxInputTokens?.message}><Input type="number" inputMode="numeric" min={1} max={2_000_000} {...register('maxInputTokens')} /></Field>
          <Field label="Max output tokens" error={errors.maxOutputTokens?.message}><Input type="number" inputMode="numeric" min={1} max={2_000_000} {...register('maxOutputTokens')} /></Field>
          <Field label="Max cost (USD)" error={errors.maxCostUsd?.message}><Input type="number" inputMode="decimal" min={0} max={100} step={0.000001} {...register('maxCostUsd')} /></Field>
          <Field label="Cooldown (seconds)" error={errors.cooldownSeconds?.message} description="A repeat trigger on the same resource is ignored for this long after a run ends.">
            <Input type="number" inputMode="numeric" min={0} max={86_400} {...register('cooldownSeconds')} />
          </Field>
          <Field label="Max concurrent runs" error={errors.maxConcurrent?.message}><Input type="number" inputMode="numeric" min={1} max={5} {...register('maxConcurrent')} /></Field>
        </div>
      </Fieldset>
      <CheckRow registration={register('enabled')}>Enabled</CheckRow>
    </FormDialog>
  );
}
