import { Link } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { StatusBadge } from '@/features/shared/status-badge';
import { CopyButton } from '@/components/ui/copy-button';
import { Callout } from '@/features/shared/callout';
import { cn } from '@/lib/utils';
import {
  actionLabel, advisorSummary, autoMergeSummary, presetSummary, classOutcome, DECISION_LABELS, DECISION_TONES, decisionAdvisorSummary, type EffectivePolicy, effectLabel,
  POLICY_ACTION_CLASSES, POLICY_ADVISOR_DEFAULTS, POLICY_ADVISOR_FALLBACK_LABELS, POLICY_BUDGET_FIELDS, POLICY_SCOPE_FIELDS,
  type PolicyChange, type PolicyDocument, type PolicyValidation
} from './policy-model';
import { arr, rec, str, text } from '@/lib/format';

const Muted = ({ children }: { children: ReactNode }) => <span className="text-muted-foreground">{children}</span>;

/** A scrollable, captioned table: the frame scrolls on a phone instead of widening the page. */
export function PolicyTable({ caption, head, children, testId }: { caption: string; head: string[]; children: ReactNode; testId?: string }) {
  return (
    <div role="region" aria-label={caption} tabIndex={0} data-testid={testId} className="relative overflow-x-auto rounded-lg border bg-surface outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50">
      <table className="w-full border-collapse text-sm">
        <caption className="sr-only">{caption}</caption>
        <thead>
          <tr className="border-b text-left text-xs text-muted-foreground">
            {head.map((cell, index) => <th key={cell || index} scope="col" className="px-3 py-2 font-medium">{cell || <span className="sr-only">Actions</span>}</th>)}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}

export function Row({ name, cells }: { name: ReactNode; cells: ReactNode[] }) {
  return (
    <tr className="border-b last:border-b-0 align-top">
      <th scope="row" className="px-3 py-2 text-left font-medium">{name}</th>
      {cells.map((cell, index) => <td key={index} className="px-3 py-2">{cell}</td>)}
    </tr>
  );
}

const Code = ({ children }: { children: ReactNode }) => <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs break-all">{children}</code>;

function Entries({ values }: { values: unknown }) {
  const list = arr<unknown>(values).map(String);
  if (!list.length) return <Muted>None</Muted>;
  return <span className="flex flex-wrap gap-1">{list.map((value) => <Code key={value}>{value}</Code>)}</span>;
}

const classList = (values: unknown) => {
  const list = arr<unknown>(values).map((value) => actionLabel(String(value)));
  return list.length ? list.join(', ') : <Muted>None</Muted>;
};

/** A field-level diff between two policy documents, as the runner computed it. */
export function PolicyChanges({ changes, title }: { changes: readonly PolicyChange[]; title: string }) {
  if (!changes.length) return <p className="text-sm text-muted-foreground">{title}: none.</p>;
  return (
    <div className="grid gap-2">
      <h3 className="text-sm font-semibold">{title}</h3>
      <PolicyTable caption={title} head={['Field', 'Before', 'After']}>
        {changes.map((change) => (
          <Row key={change.path} name={<Code>{change.path}</Code>} cells={[
            change.before === null ? <Muted>unset</Muted> : <Code>{change.before}</Code>,
            change.after === null ? <Muted>unset</Muted> : <Code>{change.after}</Code>
          ]} />
        ))}
      </PolicyTable>
    </div>
  );
}

/** A definition list of label/value pairs for policy facts. */
function Facts({ items }: { items: Array<[string, ReactNode]> }) {
  return (
    <dl className="grid grid-cols-1 gap-x-6 gap-y-3 sm:grid-cols-2">
      {items.map(([label, value]) => (
        <div key={label} className="grid min-w-0 gap-0.5">
          <dt className="text-xs text-muted-foreground">{label}</dt>
          <dd className="min-w-0 break-words text-sm">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** The merged policy the runner enforces, with where each effect comes from. */
export function EffectivePolicyView({ effective, title }: { effective: EffectivePolicy; title: string }) {
  return (
    <div className="grid gap-3" data-testid="effective-policy">
      <h3 className="text-sm font-semibold">{title}</h3>
      <PolicyTable caption={title} head={['Action', 'Outcome', 'Source', 'Delegable']}>
        {POLICY_ACTION_CLASSES.map((actionClass) => {
          const outcome = classOutcome(effective, actionClass);
          return (
            <Row key={actionClass} name={actionLabel(actionClass)} cells={[
              <StatusBadge key="outcome" tone={outcome.tone}>{outcome.label}</StatusBadge>,
              outcome.rule ? outcome.rule.source : <Muted>—</Muted>,
              outcome.rule?.delegable ? 'Yes' : 'No'
            ]} />
          );
        })}
      </PolicyTable>
      <Facts items={[
        ...POLICY_SCOPE_FIELDS.map((field): [string, ReactNode] => [field.label, <Entries key={field.key} values={effective.scope[field.key]} />]),
        ...POLICY_BUDGET_FIELDS.map((field): [string, ReactNode] => [field.label, str(effective.budget[field.key])]),
        ['Approval expiry (seconds)', str(effective.approval.ttlSeconds)],
        ['Execution-risk advisor', advisorSummary(effective.advisor)],
        ['Capability preset', presetSummary(effective.preset)],
        ['Auto-merge', autoMergeSummary(effective.autoMerge)]
      ]} />
      {effective.ignoredProjectFields.length ? (
        <Callout tone="warning" title="Ignored project fields">
          <ul className="list-disc pl-4">{effective.ignoredProjectFields.map((item) => <li key={item}>{item}</li>)}</ul>
        </Callout>
      ) : null}
    </div>
  );
}

function ItemBlock({ title, items, tone }: { title: string; items: readonly string[]; tone: 'error' | 'warning' }) {
  if (!items.length) return null;
  return (
    <div className={cn('grid gap-1 rounded-lg border p-3 text-sm', tone === 'error' ? 'border-destructive/50' : 'border-warning/60 bg-warning/10')}>
      <h3 className="font-semibold">{title}</h3>
      <ul className="list-disc pl-4">{items.map((item) => <li key={item}>{item}</li>)}</ul>
    </div>
  );
}

/** Errors, refused widenings, weakenings to confirm and the field diff from "Check changes". */
export function ValidationResult({ validation }: { validation: PolicyValidation }) {
  const verdict = !validation.valid
    ? <><StatusBadge tone="danger">Refused</StatusBadge> Fix the items below before saving.</>
    : validation.weakenings.length
      ? <><StatusBadge tone="warning">Weakens</StatusBadge> Saving asks you to confirm the weakening.</>
      : <><StatusBadge tone="success">Valid</StatusBadge> This change does not weaken the effective policy.</>;
  return (
    <div className="grid gap-3" data-testid="policy-validation">
      <p className="flex flex-wrap items-center gap-2 text-sm">{verdict}</p>
      <ItemBlock title="Invalid fields" items={validation.errors} tone="error" />
      <ItemBlock title="Widens the global policy (a project can only narrow it)" items={validation.widenings} tone="error" />
      <ItemBlock title="Weakens the effective policy" items={validation.weakenings} tone="warning" />
      <PolicyChanges changes={validation.changes} title="Changes against the saved policy" />
      {validation.effective ? <EffectivePolicyView effective={validation.effective} title="Effective policy after this change" /> : null}
    </div>
  );
}

/** Global value, project setting and the effective result side by side. */
export function InheritanceTable({ global, project, effective }: { global: PolicyDocument; project: PolicyDocument | null; effective: EffectivePolicy }) {
  const inherit = <Muted>inherit</Muted>;
  const own = rec(project);
  const defaults = rec(global.defaults);
  const rules = rec(own.rules);
  const ownScope = rec(own.scope);
  const ownBudget = rec(own.budget);
  const ownAdvisor = rec(own.advisor);
  const globalAdvisor = { ...POLICY_ADVISOR_DEFAULTS, ...rec(global.advisor) };
  const effectiveAdvisor = { ...POLICY_ADVISOR_DEFAULTS, ...effective.advisor };
  const advisorValue = (source: Record<string, unknown>, key: string) => {
    if (key === 'enabled') return source.enabled ? 'On' : 'Off';
    if (key === 'fallback') return POLICY_ADVISOR_FALLBACK_LABELS[String(source.fallback)] ?? str(source.fallback);
    return str(source[key]);
  };
  const rows: Array<[string, ReactNode, ReactNode, ReactNode]> = [
    ['Allowed classes', classList(global.allowedActionClasses), own.allowedActionClasses ? classList(own.allowedActionClasses) : inherit, classList(effective.allowedActionClasses)],
    ['Hard deny', classList(global.hardDeny), own.hardDeny ? classList(own.hardDeny) : inherit, classList(effective.hardDeny)],
    ['Mandatory approval', classList(global.mandatoryApproval), own.mandatoryApproval ? classList(own.mandatoryApproval) : inherit, classList(effective.mandatoryApproval)],
    ...POLICY_ACTION_CLASSES.map((actionClass): [string, ReactNode, ReactNode, ReactNode] => {
      const base = rec(defaults[actionClass]);
      const rule = effective.effects.find((entry) => entry.actionClass === actionClass);
      return [
        `${actionLabel(actionClass)} effect`,
        base.effect ? <>{effectLabel(base.effect)}{base.delegable ? <span className="ml-1 rounded border px-1 text-xs">delegable</span> : null}</> : <Muted>require approval</Muted>,
        rules[actionClass] ? effectLabel(rules[actionClass]) : inherit,
        rule ? effectLabel(rule.effect) : <Muted>not allowed</Muted>
      ];
    }),
    ...POLICY_SCOPE_FIELDS.map((field): [string, ReactNode, ReactNode, ReactNode] => [
      field.label, <Entries key="g" values={rec(global.scope)[field.key]} />, ownScope[field.key] ? <Entries values={ownScope[field.key]} /> : inherit, <Entries key="e" values={effective.scope[field.key]} />
    ]),
    ...POLICY_BUDGET_FIELDS.map((field): [string, ReactNode, ReactNode, ReactNode] => [
      field.label, str(rec(global.budget)[field.key]), ownBudget[field.key] !== undefined ? str(ownBudget[field.key]) : inherit, str(effective.budget[field.key])
    ]),
    ['Approval expiry (seconds)', str(rec(global.approval).ttlSeconds), rec(own.approval).ttlSeconds !== undefined ? str(rec(own.approval).ttlSeconds) : inherit, str(effective.approval.ttlSeconds)],
    ...([['enabled', 'Advisor'], ['riskThreshold', 'Advisor risk threshold'], ['minConfidence', 'Advisor minimum confidence'], ['fallback', 'Advisor fallback']] as const)
      .map(([key, name]): [string, ReactNode, ReactNode, ReactNode] => [
        name, advisorValue(globalAdvisor, key), ownAdvisor[key] !== undefined ? advisorValue(ownAdvisor, key) : inherit, advisorValue(effectiveAdvisor, key)
      ])
  ];
  return (
    <PolicyTable caption="Inheritance" head={['Field', 'Global', 'Project', 'Effective']} testId="policy-inheritance">
      {rows.map(([name, ...cells]) => <Row key={name} name={name} cells={cells} />)}
    </PolicyTable>
  );
}

function IdChip({ value, label }: { value: unknown; label: string }) {
  const id = text(value);
  if (!id) return null;
  return <span className="inline-flex min-w-0 items-center gap-1"><Code>{id}</Code><CopyButton value={id} label={`Copy ${label}`} /></span>;
}

/** One gate decision, as the runner's evaluator returned it. */
export function DecisionView({ decision }: { decision: Record<string, unknown> }) {
  const value = str(decision.decision);
  const policy = rec(decision.policy);
  const advisor = rec(decision.advisor);
  return (
    <div className="grid gap-3 rounded-lg border p-3" data-testid="policy-decision" data-decision={value}>
      <p className="flex flex-wrap items-center gap-2 text-sm">
        <StatusBadge tone={DECISION_TONES[value] ?? 'neutral'}>{DECISION_LABELS[value] ?? value}</StatusBadge>
        <Code>{str(decision.reasonCode)}</Code>
      </p>
      <ul className="grid gap-1 text-sm">
        {arr(decision.reasons).map((reason, index) => (
          <li key={`${str(reason.code)}-${index}`} className="flex flex-wrap items-center gap-2">
            <Code>{str(reason.code)}</Code><span className="rounded border px-1 text-xs">{str(reason.source)}</span><span>{str(reason.detail)}</span>
          </li>
        ))}
      </ul>
      <Facts items={[
        ['Matched rules', <Entries key="m" values={decision.matchedRules} />],
        ['Global policy', <span key="g" className="flex flex-wrap items-center gap-2">{str(policy.globalSource)}<IdChip value={policy.globalRevisionId} label="global revision" /></span>],
        ['Project policy', <span key="p" className="flex flex-wrap items-center gap-2">{str(policy.projectSource)}<IdChip value={policy.projectRevisionId} label="project revision" /></span>],
        ['Advisor', <span key="a" className="flex flex-wrap items-center gap-2">{decisionAdvisorSummary(decision.advisor)}<IdChip value={advisor.decisionId} label="advisor decision" /></span>],
        ['Approval expiry', `${str(rec(decision.approval).ttlSeconds)} seconds`],
        ['Input fingerprint', <IdChip key="f" value={decision.inputFingerprint} label="input fingerprint" />]
      ]} />
      {value === 'REQUIRE_APPROVAL' ? (
        <p className="text-sm text-muted-foreground">A real action with this outcome is held for a human decision on <Link to="/approvals" className="underline hover:text-foreground">Approvals</Link>. A simulation creates no request.</p>
      ) : null}
    </div>
  );
}
