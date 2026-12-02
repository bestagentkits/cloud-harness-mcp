import { useState } from 'react';
import { Section } from '@/components/data/section';
import { ActionButton } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { CheckField } from './policy-editor';
import { POLICY_ACTION_CLASSES, POLICY_ACTION_LABELS, POLICY_PLATFORM_EFFECTS, EMPTY_SIMULATION, type SimulationForm } from './policy-model';
import { DecisionView } from './policy-views';

const TEXT_FIELDS: Array<{ key: keyof SimulationForm; label: string; placeholder?: string }> = [
  { key: 'repository', label: 'Repository', placeholder: 'owner/name' },
  { key: 'branch', label: 'Branch', placeholder: 'agent/fix-123' },
  { key: 'command', label: 'Command', placeholder: 'npm test' },
  { key: 'host', label: 'Network host', placeholder: 'api.github.com' },
  { key: 'packageEcosystem', label: 'Package ecosystem', placeholder: 'npm' },
  { key: 'packageName', label: 'Package name' },
  { key: 'packageRegistry', label: 'Package registry', placeholder: 'registry.npmjs.org' }
];

/**
 * One proposed action through the runner's gate evaluator. The browser only builds the action
 * descriptor; the decision, its reasons and the advisor's part are the runner's answer.
 */
export function PolicySimulation({ project, onSimulate }: {
  project: boolean;
  onSimulate: (form: SimulationForm) => Promise<{ decision?: Record<string, unknown>; error?: string }>;
}) {
  const [form, setForm] = useState<SimulationForm>(EMPTY_SIMULATION);
  const [result, setResult] = useState<{ decision?: Record<string, unknown>; error?: string } | null>(null);
  const set = (patch: Partial<SimulationForm>) => setForm((current) => ({ ...current, ...patch }));

  return (
    <Section
      id="policy-simulate"
      title="Simulate an action"
      description={`The runner evaluates this action with the same gate that execution uses${project ? ', bound to this project' : ''}. Free-text reasons are never part of a decision.`}
    >
      <div role="group" aria-label="Simulate an action" className="grid gap-4">
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          <Field label="Action">
            <NativeSelect value={form.actionClass} onChange={(event) => set({ actionClass: event.target.value })}>
              {POLICY_ACTION_CLASSES.map((value) => <option key={value} value={value}>{POLICY_ACTION_LABELS[value]}</option>)}
            </NativeSelect>
          </Field>
          {TEXT_FIELDS.map((field) => (
            <Field key={field.key} label={field.label}>
              <Input spellCheck={false} placeholder={field.placeholder} value={form[field.key] as string} onChange={(event) => set({ [field.key]: event.target.value })} />
            </Field>
          ))}
          <Field label="Paths" description="One workspace-relative path per line.">
            <Textarea rows={2} spellCheck={false} className="font-mono text-xs" placeholder="src/index.ts" value={form.paths} onChange={(event) => set({ paths: event.target.value })} />
          </Field>
        </div>
        <fieldset className="grid gap-2">
          <legend className="mb-1 text-sm font-semibold">Platform effects the broker reports</legend>
          <div className="flex flex-wrap gap-x-4 gap-y-2">
            {POLICY_PLATFORM_EFFECTS.map((effect) => (
              <CheckField
                key={effect}
                label={effect.replaceAll('_', ' ')}
                checked={form.platformEffects.includes(effect)}
                onChange={(on) => set({ platformEffects: on ? [...form.platformEffects, effect] : form.platformEffects.filter((value) => value !== effect) })}
              />
            ))}
          </div>
        </fieldset>
        <CheckField label="Evaluate the unsaved editor draft instead of the saved policy" checked={form.useDraft} onChange={(on) => set({ useDraft: on })} />
        <div>
          <ActionButton variant="outline" pendingLabel="Simulating…" onAction={async () => { setResult(await onSimulate(form)); }}>Simulate</ActionButton>
        </div>
        <p role="status" aria-live="polite" data-testid="simulation-status" className="min-h-5 text-sm text-destructive">{result?.error ?? ''}</p>
      </div>
      {result?.decision ? <DecisionView decision={result.decision} /> : null}
    </Section>
  );
}
