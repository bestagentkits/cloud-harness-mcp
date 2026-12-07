import { type ReactNode, useId } from 'react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { NativeSelect } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import {
  actionLabel, applyPreset, POLICY_ACTION_CLASSES, POLICY_PRESET_CLASSES, POLICY_PRESET_DESCRIPTIONS, POLICY_PRESET_LABELS, POLICY_PRESETS,
  type PolicyDocument, type PolicyPreset, type PolicyMergeMethod, POLICY_MERGE_METHOD_LABELS, POLICY_MERGE_METHODS, POLICY_ADVISOR_FALLBACK_LABELS, POLICY_BUDGET_FIELDS, POLICY_EFFECT_LABELS, POLICY_EFFECTS,
  POLICY_SCOPE_FIELDS, type PolicyActionClass, type PolicyForm, type PolicyScopeName
} from './policy-model';
import { PolicyTable, Row } from './policy-views';

type ClassListKey = 'allowedActionClasses' | 'hardDeny' | 'mandatoryApproval';
type EditorProps = { scope: PolicyScopeName; form: PolicyForm; onChange: (next: PolicyForm) => void };

export function CheckField({ label, checked, onChange, srLabel }: { label: string; checked: boolean; onChange: (checked: boolean) => void; srLabel?: string }) {
  const id = useId();
  return (
    <span className="inline-flex items-center gap-2">
      <Checkbox id={id} checked={checked} onCheckedChange={(value) => onChange(value === true)} aria-label={srLabel} />
      <Label htmlFor={id} className="text-sm font-normal">{label}</Label>
    </span>
  );
}

function ClassMatrix({ scope, form, onChange }: EditorProps) {
  const global = scope === 'global';
  const toggle = (key: ClassListKey, actionClass: PolicyActionClass, on: boolean) => onChange({
    ...form, [key]: on ? [...form[key].filter((value) => value !== actionClass), actionClass] : form[key].filter((value) => value !== actionClass)
  });
  const check = (key: ClassListKey, actionClass: PolicyActionClass, label: string) => (
    <CheckField label={label} srLabel={`${actionLabel(actionClass)}: ${label}`} checked={form[key].includes(actionClass)} onChange={(on) => toggle(key, actionClass, on)} />
  );
  return (
    <fieldset className="grid gap-2">
      <legend className="mb-1 text-sm font-semibold">Action classes</legend>
      {global ? (
        <p className="text-xs text-muted-foreground">With no default effect a class requires approval. Ticking Projects may choose on such a class saves Require approval as its default, which projects may then change.</p>
      ) : (
        <CheckField label="Restrict this project to the classes marked Keep" checked={form.restrictClasses} onChange={(on) => onChange({ ...form, restrictClasses: on })} />
      )}
      <PolicyTable
        caption="Action classes"
        head={global ? ['Action', 'Allowed', 'Hard deny', 'Mandatory approval', 'Default effect', 'Delegation'] : ['Action', 'Allowed classes', 'Hard deny', 'Mandatory approval', 'Rule']}
      >
        {POLICY_ACTION_CLASSES.map((actionClass) => {
          const effect = (
            <NativeSelect
              key="effect"
              aria-label={`${actionLabel(actionClass)} ${global ? 'default' : 'rule'}`}
              className="min-w-44"
              value={form.effects[actionClass]}
              onChange={(event) => onChange({ ...form, effects: { ...form.effects, [actionClass]: event.target.value } })}
            >
              <option value="">{global ? 'Require approval (no default)' : 'Inherit'}</option>
              {POLICY_EFFECTS.map((value) => <option key={value} value={value}>{POLICY_EFFECT_LABELS[value]}</option>)}
            </NativeSelect>
          );
          const cells = [
            check('allowedActionClasses', actionClass, global ? 'Allowed' : 'Keep'),
            check('hardDeny', actionClass, global ? 'Hard deny' : 'Deny here'),
            check('mandatoryApproval', actionClass, 'Always approve'),
            effect
          ];
          if (global) {
            cells.push(
              <CheckField
                key="delegable"
                label="Projects may choose"
                srLabel={`${actionLabel(actionClass)}: projects may choose`}
                checked={form.delegable[actionClass]}
                onChange={(on) => onChange({ ...form, delegable: { ...form.delegable, [actionClass]: on } })}
              />
            );
          }
          return <Row key={actionClass} name={actionLabel(actionClass)} cells={cells} />;
        })}
      </PolicyTable>
    </fieldset>
  );
}

function ScopeFields({ scope, form, onChange }: EditorProps) {
  const project = scope === 'project';
  return (
    <fieldset className="grid gap-3">
      <legend className="mb-1 text-sm font-semibold">Scope</legend>
      <div className="grid gap-4 md:grid-cols-2">
        {POLICY_SCOPE_FIELDS.map((field) => (
          <div key={field.key} className="grid gap-2">
            {project ? (
              <CheckField
                label={`Override the global ${field.label.toLowerCase()}`}
                checked={form.scopeOverride[field.key]}
                onChange={(on) => onChange({ ...form, scopeOverride: { ...form.scopeOverride, [field.key]: on } })}
              />
            ) : null}
            <Field label={field.label} description={field.help}>
              <Textarea
                rows={3}
                spellCheck={false}
                className="font-mono text-xs"
                placeholder={project ? 'Inherit' : undefined}
                value={form.scope[field.key]}
                onChange={(event) => onChange({ ...form, scope: { ...form.scope, [field.key]: event.target.value } })}
              />
            </Field>
          </div>
        ))}
      </div>
    </fieldset>
  );
}

function BudgetFields({ scope, form, onChange }: EditorProps) {
  const project = scope === 'project';
  return (
    <fieldset className="grid gap-3">
      <legend className="mb-1 text-sm font-semibold">Budget and approval</legend>
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {POLICY_BUDGET_FIELDS.map((field) => (
          <Field key={field.key} label={field.label}>
            <Input inputMode="numeric" placeholder={project ? 'Inherit' : undefined} value={form.budget[field.key]} onChange={(event) => onChange({ ...form, budget: { ...form.budget, [field.key]: event.target.value } })} />
          </Field>
        ))}
        <Field label="Approval expiry (seconds)">
          <Input inputMode="numeric" placeholder={project ? 'Inherit' : undefined} value={form.ttlSeconds} onChange={(event) => onChange({ ...form, ttlSeconds: event.target.value })} />
        </Field>
      </div>
      {project ? <p className="text-xs text-muted-foreground">A project value can only be lower than the global value.</p> : null}
    </fieldset>
  );
}

function AdvisorFields({ scope, form, onChange, typesafe }: EditorProps & { typesafe: ReactNode }) {
  const project = scope === 'project';
  return (
    <fieldset className="grid gap-3" data-testid="policy-advisor">
      <legend className="mb-1 text-sm font-semibold">Execution-risk advisor (Jev)</legend>
      {project ? (
        <Field label="Advisor">
          <NativeSelect className="max-w-72" value={form.advisorEnabled} onChange={(event) => onChange({ ...form, advisorEnabled: event.target.value })}>
            <option value="">Inherit</option>
            <option value="off">Turn off for this project</option>
          </NativeSelect>
        </Field>
      ) : (
        <CheckField label="Let the advisor clear Advisor or approval actions" checked={form.advisorEnabled === 'on'} onChange={(on) => onChange({ ...form, advisorEnabled: on ? 'on' : '' })} />
      )}
      <div className="grid gap-4 sm:grid-cols-3">
        <Field label="Escalate at risk (0 to 1)">
          <Input inputMode="decimal" placeholder={project ? 'Inherit' : undefined} value={form.riskThreshold} onChange={(event) => onChange({ ...form, riskThreshold: event.target.value })} />
        </Field>
        <Field label="Minimum confidence (0 to 1)">
          <Input inputMode="decimal" placeholder={project ? 'Inherit' : undefined} value={form.minConfidence} onChange={(event) => onChange({ ...form, minConfidence: event.target.value })} />
        </Field>
        <Field label="When the advisor cannot answer">
          <NativeSelect value={form.advisorFallback} onChange={(event) => onChange({ ...form, advisorFallback: event.target.value })}>
            {project ? <option value="">Inherit</option> : null}
            {(project ? ['deny'] : Object.keys(POLICY_ADVISOR_FALLBACK_LABELS)).map((value) => <option key={value} value={value}>{POLICY_ADVISOR_FALLBACK_LABELS[value]}</option>)}
          </NativeSelect>
        </Field>
      </div>
      <p className="text-xs text-muted-foreground">
        {project
          ? 'A project can only turn the advisor off, lower the risk threshold, raise the confidence floor or fall back to Deny.'
          : 'Applies only to actions whose effect is Advisor or approval. The advisor can clear such an action or escalate it to a human; it never overrides a deny or a required approval. It also needs a TypeSafe key and the execution-risk Decision Plane purpose.'}
      </p>
      {typesafe}
    </fieldset>
  );
}

/**
 * Binds a capability preset and fills the class matrix from it. The preset is a ceiling the runner's
 * gate applies on top of the rules; filling the rules only edits the draft, which the owner then
 * checks and saves through the usual weakening confirmation.
 */
function PresetFields({ scope, form, onChange, globalDocument }: EditorProps & { globalDocument: PolicyDocument | null }) {
  const project = scope === 'project';
  const selected = form.preset;
  return (
    <fieldset className="grid gap-3" data-testid="policy-preset">
      <legend className="mb-1 text-sm font-semibold">Capability preset</legend>
      <p className="text-xs text-muted-foreground">
        {project
          ? 'A project preset can only be at or below the global preset. Applying it restricts this project to the classes the preset admits.'
          : 'The widest preset an interactive agent_spawn may ask for, and a ceiling on every agent action under this policy. Applying it writes an explicit Allow default for each class the preset admits; scope, budget and approvals stay yours.'}
      </p>
      <div className="flex flex-wrap items-end gap-3">
        <Field label="Bound preset">
          <NativeSelect className="min-w-56" value={selected} onChange={(event) => onChange({ ...form, preset: event.target.value as PolicyPreset | '' })}>
            <option value="">{project ? 'Inherit the global preset' : 'None'}</option>
            {POLICY_PRESETS.map((preset) => <option key={preset} value={preset}>{POLICY_PRESET_LABELS[preset]}</option>)}
          </NativeSelect>
        </Field>
        <Button type="button" variant="outline" disabled={!selected} onClick={() => { if (selected) onChange(applyPreset(scope, form, selected, globalDocument)); }}>
          Apply preset rules
        </Button>
      </div>
      {selected ? (
        <p className="text-xs text-muted-foreground" data-testid="policy-preset-description">
          {POLICY_PRESET_DESCRIPTIONS[selected]} Admits: {POLICY_PRESET_CLASSES[selected].map(actionLabel).join(', ')}.
        </p>
      ) : null}
      {project ? (
        <div className="grid gap-1" data-testid="policy-auto-merge">
          <Field label="Auto-merge">
            <NativeSelect className="min-w-56" value={form.autoMerge} onChange={(event) => onChange({ ...form, autoMerge: event.target.value as PolicyMergeMethod | '' })}>
              <option value="">Off</option>
              {POLICY_MERGE_METHODS.map((method) => <option key={method} value={method}>{POLICY_MERGE_METHOD_LABELS[method]}</option>)}
            </NativeSelect>
          </Field>
          <p className="text-xs text-muted-foreground">
            Lets a full-autonomy run merge its own pull request. The runner still refuses unless the base branch is protected with required checks, every required check is green on the exact head commit and no review requests changes; anything it cannot confirm leaves the pull request open.
          </p>
          {form.autoMerge ? (
            <div className="grid gap-1" data-testid="policy-auto-merge-review">
              <CheckField label="Require an approving review" checked={form.autoMergeRequireReview} onChange={(on) => onChange({ ...form, autoMergeRequireReview: on })} />
              <p className="text-xs text-muted-foreground">
                The run waits until someone other than the harness approves its head commit, and stops after about an hour without one. Turning this off lets the agent merge code no human has read: the required checks run code the agent wrote, so it can change a test or build script to make them pass. Saving it off needs your confirmation. The review protects nothing if the project's workspaces have a GH_TOKEN or GITHUB_TOKEN runtime secret, because the agent can approve as you.
              </p>
            </div>
          ) : null}
        </div>
      ) : null}
    </fieldset>
  );
}

/** The form view of the draft document. */
export function PolicyFormEditor(props: EditorProps & { typesafe: ReactNode; globalDocument: PolicyDocument | null }) {
  return (
    <div className="grid gap-6">
      <PresetFields {...props} />
      <ClassMatrix {...props} />
      <ScopeFields {...props} />
      <BudgetFields {...props} />
      <AdvisorFields {...props} />
    </div>
  );
}
