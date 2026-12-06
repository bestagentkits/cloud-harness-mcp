import { arr, rec } from '@/lib/format';

/**
 * Agent execution policies: the global policy and a project override that may only narrow it.
 *
 * Everything this page shows about an outcome comes from the runner: "Check changes" returns the
 * effective policy the runner's merge computes, and "Simulate" runs the gate evaluator that
 * execution uses. The browser only turns the editor form into a policy document and back, and
 * never decides whether an action is allowed. Ported from the classic
 * `apps/api/dashboard/dashboard-policies.js`; the runner contract lives in
 * `packages/contracts/src/agent-policy-api.ts`.
 */

export const POLICY_ACTION_CLASSES = ['read', 'edit', 'test', 'vcs_local', 'publish_branch', 'open_pr', 'network', 'package_install', 'merge', 'update_branch'] as const;
export type PolicyActionClass = (typeof POLICY_ACTION_CLASSES)[number];
export const POLICY_ACTION_LABELS: Record<PolicyActionClass, string> = {
  read: 'Read', edit: 'Edit files', test: 'Run tests', vcs_local: 'Local git', publish_branch: 'Publish branch',
  open_pr: 'Open pull request', network: 'Network', package_install: 'Install packages', merge: 'Merge pull request',
  update_branch: 'Update own pull request branch'
};
export const actionLabel = (value: string) => POLICY_ACTION_LABELS[value as PolicyActionClass] ?? value;

/**
 * Capability presets, narrowest first, and the classes each admits. The runner's gate enforces them
 * (`CAPABILITY_PRESET_CLASSES` in the contracts package); this copy only fills the editor form when
 * the owner activates a preset, and the runner checks and diffs the result like any other draft.
 */
export const POLICY_PRESETS = ['research', 'safe-coding', 'ship-pr', 'full-autonomy'] as const;
export type PolicyPreset = (typeof POLICY_PRESETS)[number];
export const POLICY_PRESET_LABELS: Record<PolicyPreset, string> = {
  research: 'Research', 'safe-coding': 'Safe coding', 'ship-pr': 'Ship pull requests', 'full-autonomy': 'Full autonomy'
};
export const POLICY_PRESET_DESCRIPTIONS: Record<PolicyPreset, string> = {
  research: 'Read the repository and run read-only commands such as grep or cat.',
  'safe-coding': 'Edit, build and test the checkout and inspect it with local git. CI definitions and secret files stay protected.',
  'ship-pr': 'Safe coding, plus the runner-owned verify, commit, agent/ branch push and pull request, and bounded compare-and-swap updates of that branch.',
  'full-autonomy': 'Ship pull requests, plus a fail-closed auto-merge that also needs the project auto-merge opt-in.'
};
const SHIP_CLASSES: readonly PolicyActionClass[] = ['read', 'edit', 'test', 'vcs_local', 'publish_branch', 'open_pr'];
export const POLICY_PRESET_CLASSES: Record<PolicyPreset, readonly PolicyActionClass[]> = {
  research: ['read', 'test'], 'safe-coding': ['read', 'edit', 'test', 'vcs_local'],
  'ship-pr': [...SHIP_CLASSES, 'update_branch'], 'full-autonomy': [...SHIP_CLASSES, 'merge', 'update_branch']
};
const isPreset = (value: unknown): value is PolicyPreset => POLICY_PRESETS.includes(value as PolicyPreset);

/** The merge methods a Project's auto-merge opt-in may name. Only a Project can opt in. */
export const POLICY_MERGE_METHODS = ['merge', 'squash', 'rebase'] as const;
export type PolicyMergeMethod = (typeof POLICY_MERGE_METHODS)[number];
export const POLICY_MERGE_METHOD_LABELS: Record<PolicyMergeMethod, string> = { merge: 'Merge commit', squash: 'Squash', rebase: 'Rebase' };
const isMergeMethod = (value: unknown): value is PolicyMergeMethod => POLICY_MERGE_METHODS.includes(value as PolicyMergeMethod);

export const POLICY_EFFECTS = ['allow', 'advisor_or_approval', 'require_approval'] as const;
export type PolicyEffect = (typeof POLICY_EFFECTS)[number];
export const POLICY_EFFECT_LABELS: Record<PolicyEffect, string> = { allow: 'Allow', advisor_or_approval: 'Advisor or approval', require_approval: 'Require approval' };
export const effectLabel = (value: unknown) => POLICY_EFFECT_LABELS[value as PolicyEffect] ?? String(value ?? '');

export const POLICY_SCOPE_FIELDS = [
  { key: 'repositories', label: 'Repositories', help: '*, owner/* or owner/name, one per line.' },
  { key: 'branchPrefixes', label: 'Branch prefixes', help: 'Branch names agents may publish, such as agent/.' },
  { key: 'pathScopes', label: 'Path scopes', help: 'Workspace-relative files or directories (src/), or *.' },
  { key: 'commands', label: 'Commands', help: 'Command prefixes such as npm test. Empty allows none.' },
  { key: 'packages', label: 'Packages', help: 'ecosystem:name or ecosystem:*. Empty allows none.' },
  { key: 'registries', label: 'Registries', help: 'Registry hostnames. Empty allows none.' },
  { key: 'networkHosts', label: 'Network hosts', help: 'Hostnames or *.domain. Empty allows none.' },
  { key: 'envKeys', label: 'Environment keys', help: 'Keys exec_run may set, such as CI or VITEST_*. Only narrows the platform list. Empty allows none.' }
] as const;
export type PolicyScopeKey = (typeof POLICY_SCOPE_FIELDS)[number]['key'];

/**
 * The platform environment allowlist (`DEFAULT_EXEC_ENV_KEYS` in the contracts package, which a test
 * pins this copy to). A global policy without `envKeys` uses it, so the editor shows it rather than an
 * empty list that would mean "none" once saved.
 */
export const PLATFORM_EXEC_ENV_KEYS: readonly string[] = ['NODE_ENV', 'CI', 'FORCE_COLOR', 'GOFLAGS', 'PYTEST_ADDOPTS', 'VITEST_*'];

export const POLICY_BUDGET_FIELDS = [
  { key: 'maxCostMicrosPerRun', label: 'Cost per run (micro-dollars)' },
  { key: 'maxInputTokensPerRun', label: 'Input tokens per run' },
  { key: 'maxOutputTokensPerRun', label: 'Output tokens per run' },
  { key: 'maxRunSeconds', label: 'Run time (seconds)' },
  { key: 'maxConcurrentRuns', label: 'Concurrent runs' }
] as const;
export type PolicyBudgetKey = (typeof POLICY_BUDGET_FIELDS)[number]['key'];

/** The execution-risk advisor (Jev). Absent from a global policy means off with these settings. */
export const POLICY_ADVISOR_DEFAULTS = { enabled: false, riskThreshold: 0.5, minConfidence: 0.7, fallback: 'require_approval' } as const;
export const POLICY_ADVISOR_FALLBACK_LABELS: Record<string, string> = { require_approval: 'Require approval', deny: 'Deny' };
export const POLICY_ADVISOR_REASON_LABELS: Record<string, string> = {
  disabled: 'not enabled', unconfigured: 'no TypeSafe key', timeout: 'timed out', rate_limited: 'rate limited',
  invalid_answer: 'invalid answer', low_confidence: 'low confidence', redaction_failed: 'redaction failed', unavailable: 'unavailable',
  sensitive_paths: 'CI or dependency files are never sent to Jev'
};
export const POLICY_PLATFORM_EFFECTS = ['credential_access', 'docker_access', 'network_escalation', 'outside_workspace', 'privilege_escalation'] as const;

export type PolicyScopeName = 'global' | 'project';
export type PolicyDocument = Record<string, unknown>;

// ---------------------------------------------------------------- the editor form

/**
 * The editor form as plain values. Text fields stay text until a document is built, so a
 * malformed number reaches the runner as typed and the runner names the field.
 */
export type PolicyForm = {
  allowedActionClasses: PolicyActionClass[];
  hardDeny: PolicyActionClass[];
  mandatoryApproval: PolicyActionClass[];
  /** Project only: restrict the project to the classes in `allowedActionClasses`. */
  restrictClasses: boolean;
  /** Global: the default effect ('' = none, which requires approval). Project: the rule ('' = inherit). */
  effects: Record<PolicyActionClass, string>;
  /** Global only: projects may choose this class's effect. */
  delegable: Record<PolicyActionClass, boolean>;
  scope: Record<PolicyScopeKey, string>;
  /** Project only: the project replaces the global list for this field. */
  scopeOverride: Record<PolicyScopeKey, boolean>;
  budget: Record<PolicyBudgetKey, string>;
  ttlSeconds: string;
  /** Global: 'on' or ''. Project: 'off' (turn it off here) or '' (inherit). */
  advisorEnabled: string;
  riskThreshold: string;
  minConfidence: string;
  /** Global: 'require_approval' or 'deny'. Project: 'deny' or '' (inherit). */
  advisorFallback: string;
  /** The bound capability preset, or '' for none. */
  preset: PolicyPreset | '';
  /** Project only: the auto-merge opt-in's merge method, or '' for no opt-in. */
  autoMerge: PolicyMergeMethod | '';
  /** Project only: an opted-in merge waits for an approving review from another identity (default on). */
  autoMergeRequireReview: boolean;
};

const byClass = <T>(value: (actionClass: PolicyActionClass) => T) => Object.fromEntries(POLICY_ACTION_CLASSES.map((actionClass) => [actionClass, value(actionClass)])) as Record<PolicyActionClass, T>;
const byScope = <T>(value: (key: PolicyScopeKey) => T) => Object.fromEntries(POLICY_SCOPE_FIELDS.map((field) => [field.key, value(field.key)])) as Record<PolicyScopeKey, T>;
const byBudget = <T>(value: (key: PolicyBudgetKey) => T) => Object.fromEntries(POLICY_BUDGET_FIELDS.map((field) => [field.key, value(field.key)])) as Record<PolicyBudgetKey, T>;
const classes = (value: unknown): PolicyActionClass[] => arr<unknown>(value).filter((entry): entry is PolicyActionClass => POLICY_ACTION_CLASSES.includes(entry as PolicyActionClass));
const textOf = (value: unknown) => (value === undefined || value === null ? '' : String(value));

/** The form showing `document` (null for a project without a policy). */
export function formFromDocument(scope: PolicyScopeName, document: PolicyDocument | null | undefined): PolicyForm {
  const doc = rec(document);
  const defaults = rec(doc.defaults);
  const rules = rec(doc.rules);
  const scopeValues = rec(doc.scope);
  const budget = rec(doc.budget);
  const advisor = rec(doc.advisor);
  const global = scope === 'global';
  return {
    allowedActionClasses: classes(doc.allowedActionClasses),
    hardDeny: classes(doc.hardDeny),
    mandatoryApproval: classes(doc.mandatoryApproval),
    restrictClasses: Array.isArray(doc.allowedActionClasses),
    effects: byClass((actionClass) => textOf(global ? rec(defaults[actionClass]).effect : rules[actionClass])),
    delegable: byClass((actionClass) => rec(defaults[actionClass]).delegable === true),
    scope: byScope((key) => (global && key === 'envKeys' && !Array.isArray(scopeValues[key]) ? PLATFORM_EXEC_ENV_KEYS : arr<unknown>(scopeValues[key]).map(String)).join('\n')),
    scopeOverride: byScope((key) => Array.isArray(scopeValues[key])),
    budget: byBudget((key) => textOf(budget[key])),
    ttlSeconds: textOf(rec(doc.approval).ttlSeconds),
    advisorEnabled: global ? (advisor.enabled === true ? 'on' : '') : (advisor.enabled === false ? 'off' : ''),
    riskThreshold: textOf(advisor.riskThreshold ?? (global ? POLICY_ADVISOR_DEFAULTS.riskThreshold : '')),
    minConfidence: textOf(advisor.minConfidence ?? (global ? POLICY_ADVISOR_DEFAULTS.minConfidence : '')),
    advisorFallback: global ? textOf(advisor.fallback ?? POLICY_ADVISOR_DEFAULTS.fallback) : (advisor.fallback === 'deny' ? 'deny' : ''),
    preset: isPreset(doc.preset) ? doc.preset : '',
    autoMerge: !global && isMergeMethod(rec(doc.autoMerge).method) ? rec(doc.autoMerge).method as PolicyMergeMethod : '',
    autoMergeRequireReview: rec(doc.autoMerge).requireApprovingReview !== false
  };
}

/** Splits a textarea into trimmed, de-duplicated, non-empty lines. */
export function linesToList(text: string): string[] {
  const seen = new Set<string>();
  for (const line of text.split(/\r?\n/u)) {
    const value = line.trim();
    if (value) seen.add(value);
  }
  return [...seen];
}

/** A decimal field becomes a number; anything else is sent as typed so the runner reports the field. */
function numberField(text: string): number | string | undefined {
  const value = text.trim();
  if (value === '') return undefined;
  return /^\d{1,15}$/u.test(value) ? Number(value) : value;
}

/** A value between 0 and 1 becomes a number; anything else is sent as typed so the runner reports the field. */
function unitField(text: string): number | string | undefined {
  const value = text.trim();
  if (value === '') return undefined;
  return /^(?:0|1|0?\.\d{1,6}|1\.0{1,6})$/u.test(value) ? Number(value) : value;
}

const ordered = (values: readonly PolicyActionClass[]) => POLICY_ACTION_CLASSES.filter((actionClass) => values.includes(actionClass));

function globalDocument(form: PolicyForm): PolicyDocument {
  const defaults: Record<string, unknown> = {};
  for (const actionClass of POLICY_ACTION_CLASSES) {
    const effect = form.effects[actionClass];
    const delegable = form.delegable[actionClass];
    if (POLICY_EFFECTS.includes(effect as PolicyEffect)) defaults[actionClass] = { effect, delegable };
    // "No default" means require approval; keeping the delegation turns it into that explicit default.
    else if (delegable) defaults[actionClass] = { effect: 'require_approval', delegable: true };
  }
  const advisor = {
    enabled: form.advisorEnabled === 'on',
    riskThreshold: unitField(form.riskThreshold) ?? POLICY_ADVISOR_DEFAULTS.riskThreshold,
    minConfidence: unitField(form.minConfidence) ?? POLICY_ADVISOR_DEFAULTS.minConfidence,
    fallback: Object.hasOwn(POLICY_ADVISOR_FALLBACK_LABELS, form.advisorFallback) ? form.advisorFallback : POLICY_ADVISOR_DEFAULTS.fallback
  };
  // An untouched, disabled advisor is the same as none, so a policy that never used it stays unchanged.
  const untouched = (Object.keys(POLICY_ADVISOR_DEFAULTS) as Array<keyof typeof advisor>).every((key) => advisor[key] === POLICY_ADVISOR_DEFAULTS[key]);
  return {
    version: 1,
    hardDeny: ordered(form.hardDeny),
    mandatoryApproval: ordered(form.mandatoryApproval),
    allowedActionClasses: ordered(form.allowedActionClasses),
    defaults,
    scope: globalScope(form),
    budget: byBudget((key) => numberField(form.budget[key])),
    approval: { ttlSeconds: numberField(form.ttlSeconds), approverRoles: ['owner'] },
    ...(untouched ? {} : { advisor }),
    ...(form.preset ? { preset: form.preset } : {})
  };
}

/**
 * The global scope lists. An `envKeys` list equal to the platform list is left out, so a policy that never set it
 * keeps using the platform list and saving it unchanged writes nothing new.
 */
function globalScope(form: PolicyForm): Record<string, string[]> {
  const scope: Record<string, string[]> = byScope((key) => linesToList(form.scope[key]));
  const envKeys = scope.envKeys ?? [];
  if (envKeys.length === PLATFORM_EXEC_ENV_KEYS.length && envKeys.every((key, index) => key === PLATFORM_EXEC_ENV_KEYS[index])) delete scope.envKeys;
  return scope;
}

function projectDocument(form: PolicyForm): PolicyDocument {
  const document: PolicyDocument = { version: 1 };
  if (form.hardDeny.length) document.hardDeny = ordered(form.hardDeny);
  if (form.mandatoryApproval.length) document.mandatoryApproval = ordered(form.mandatoryApproval);
  if (form.restrictClasses) document.allowedActionClasses = ordered(form.allowedActionClasses);
  const rules: Record<string, string> = {};
  for (const actionClass of POLICY_ACTION_CLASSES) {
    const effect = form.effects[actionClass];
    if (POLICY_EFFECTS.includes(effect as PolicyEffect)) rules[actionClass] = effect;
  }
  if (Object.keys(rules).length) document.rules = rules;
  const scope: Record<string, string[]> = {};
  for (const field of POLICY_SCOPE_FIELDS) if (form.scopeOverride[field.key]) scope[field.key] = linesToList(form.scope[field.key]);
  if (Object.keys(scope).length) document.scope = scope;
  const budget: Record<string, unknown> = {};
  for (const field of POLICY_BUDGET_FIELDS) {
    const value = numberField(form.budget[field.key]);
    if (value !== undefined) budget[field.key] = value;
  }
  if (Object.keys(budget).length) document.budget = budget;
  const ttlSeconds = numberField(form.ttlSeconds);
  if (ttlSeconds !== undefined) document.approval = { ttlSeconds };
  const advisor: Record<string, unknown> = {};
  if (form.advisorEnabled === 'off') advisor.enabled = false;
  const riskThreshold = unitField(form.riskThreshold);
  if (riskThreshold !== undefined) advisor.riskThreshold = riskThreshold;
  const minConfidence = unitField(form.minConfidence);
  if (minConfidence !== undefined) advisor.minConfidence = minConfidence;
  if (form.advisorFallback === 'deny') advisor.fallback = 'deny';
  if (Object.keys(advisor).length) document.advisor = advisor;
  if (form.preset) document.preset = form.preset;
  // The runner defaults to requiring a review, so only turning it off is written.
  if (form.autoMerge) document.autoMerge = form.autoMergeRequireReview ? { method: form.autoMerge } : { method: form.autoMerge, requireApprovingReview: false };
  return document;
}

/**
 * The form with `preset` activated, mirroring `presetGlobalPolicy` and `presetProjectPolicy` in the
 * contracts package. Global: binds the preset and writes an explicit Allow default for each class it
 * admits, adding the class to the allowed classes and lifting it from the hard denies. Project: binds
 * the preset and restricts the project to the classes both the preset and the global policy admit.
 * Nothing is saved here: the owner reviews the draft, and "Save" shows the runner's weakening diff.
 * `preset-parity.test.ts` checks that both build the same documents.
 */
export function applyPreset(scope: PolicyScopeName, form: PolicyForm, preset: PolicyPreset, globalDocument: PolicyDocument | null): PolicyForm {
  const admitted = POLICY_PRESET_CLASSES[preset];
  if (scope === 'project') {
    const base = form.restrictClasses ? form.allowedActionClasses : classes(rec(globalDocument).allowedActionClasses);
    return { ...form, preset, restrictClasses: true, allowedActionClasses: ordered(base.filter((actionClass) => admitted.includes(actionClass))) };
  }
  return {
    ...form,
    preset,
    hardDeny: form.hardDeny.filter((actionClass) => !admitted.includes(actionClass)),
    allowedActionClasses: ordered([...form.allowedActionClasses, ...admitted]),
    effects: { ...form.effects, ...Object.fromEntries(admitted.map((actionClass) => [actionClass, 'allow'])) }
  };
}

/** The policy document the form describes. A project document carries only what the owner narrowed. */
export function documentFromForm(scope: PolicyScopeName, form: PolicyForm): PolicyDocument {
  return scope === 'global' ? globalDocument(form) : projectDocument(form);
}

// ---------------------------------------------------------------- simulation

export type SimulationForm = {
  actionClass: string; repository: string; branch: string; command: string; paths: string; host: string;
  packageEcosystem: string; packageName: string; packageRegistry: string; platformEffects: string[]; useDraft: boolean;
};

export const EMPTY_SIMULATION: SimulationForm = {
  actionClass: 'edit', repository: '', branch: '', command: '', paths: '', host: '',
  packageEcosystem: '', packageName: '', packageRegistry: '', platformEffects: [], useDraft: false
};

/** The action descriptor a simulation form describes. Empty fields are left out; there is no free-text reason. */
export function actionFromSimulation(form: SimulationForm): Record<string, unknown> {
  const action: Record<string, unknown> = { version: 1, actionClass: form.actionClass.trim(), repository: form.repository.trim() };
  if (form.branch.trim()) action.branch = form.branch.trim();
  const paths = linesToList(form.paths);
  if (paths.length) action.paths = paths;
  const command = form.command.trim().split(/\s+/u).filter(Boolean);
  if (command.length) action.command = command;
  if (form.packageName.trim() || form.packageEcosystem.trim() || form.packageRegistry.trim()) {
    action.package = { ecosystem: form.packageEcosystem.trim(), name: form.packageName.trim(), registry: form.packageRegistry.trim() };
  }
  if (form.host.trim()) action.host = form.host.trim();
  const platformEffects = form.platformEffects.filter((effect) => (POLICY_PLATFORM_EFFECTS as readonly string[]).includes(effect));
  if (platformEffects.length) action.platformEffects = platformEffects;
  return action;
}

// ---------------------------------------------------------------- runner answers

export type PolicyHead = { revisionId: string; version: number; document: PolicyDocument; createdAt?: string; note?: string | null };
export type EffectiveRule = { actionClass: string; effect: string; source: string; delegable: boolean; mandatoryApproval: boolean };
export type EffectivePolicy = {
  hardDeny: string[]; mandatoryApproval: string[]; allowedActionClasses: string[]; effects: EffectiveRule[];
  scope: Record<string, unknown>; budget: Record<string, unknown>; approval: Record<string, unknown>; advisor: Record<string, unknown>;
  ignoredProjectFields: string[];
  /** The preset the merge bound, or null when none is. */
  preset: PolicyPreset | null;
  /** The Project's auto-merge opt-in, or null when the project has none. */
  autoMerge: { method: PolicyMergeMethod; requireApprovingReview: boolean } | null;
};
export type PolicyView = {
  head: PolicyHead | null;
  projectState: 'active' | 'unknown' | null;
  globalDocument: PolicyDocument | null;
  globalSource: string | null;
  effective: EffectivePolicy | null;
};
export type PolicyChange = { path: string; before: string | null; after: string | null };
export type PolicyValidation = {
  valid: boolean; errors: string[]; widenings: string[]; weakenings: string[]; changes: PolicyChange[];
  effective: EffectivePolicy | null; weakeningDigest: string | null;
};
export type RevisionSummary = { revisionId: string; version: number; createdAt: string; note: string | null; rollbackOf: string | null };
export type PolicyHistory = { revisions: RevisionSummary[]; headRevisionId: string | null; nextBeforeVersion: number | null };
export type ProjectPolicyEntry = { projectId: string; version: number | null; orphaned: boolean };
export type PolicyOverview = { projects: ProjectPolicyEntry[]; projectsTruncated: boolean };

const strings = (value: unknown) => arr<unknown>(value).map(String);

function readHead(value: unknown): PolicyHead | null {
  const head = rec(value);
  if (typeof head.revisionId !== 'string' || typeof head.version !== 'number') return null;
  return { revisionId: head.revisionId, version: head.version, document: rec(head.document), createdAt: textOf(head.createdAt), note: typeof head.note === 'string' ? head.note : null };
}

export function readEffective(value: unknown): EffectivePolicy | null {
  if (!value || typeof value !== 'object') return null;
  const effective = rec(value);
  return {
    hardDeny: strings(effective.hardDeny),
    mandatoryApproval: strings(effective.mandatoryApproval),
    allowedActionClasses: strings(effective.allowedActionClasses),
    effects: arr(effective.effects).map((entry) => ({
      actionClass: textOf(entry.actionClass), effect: textOf(entry.effect), source: textOf(entry.source),
      delegable: entry.delegable === true, mandatoryApproval: entry.mandatoryApproval === true
    })),
    scope: rec(effective.scope), budget: rec(effective.budget), approval: rec(effective.approval), advisor: rec(effective.advisor),
    ignoredProjectFields: strings(effective.ignoredProjectFields),
    preset: isPreset(effective.preset) ? effective.preset : null,
    autoMerge: isMergeMethod(rec(effective.autoMerge).method)
      ? { method: rec(effective.autoMerge).method as PolicyMergeMethod, requireApprovingReview: rec(effective.autoMerge).requireApprovingReview !== false }
      : null
  };
}

/** `GET /agent-policies/global` or `/agent-policies/projects/:id`, unwrapped. */
export function readPolicyView(data: unknown): PolicyView {
  const body = rec(data);
  const global = rec(body.global);
  const state = body.projectState;
  return {
    head: readHead(body.head),
    projectState: state === 'active' || state === 'unknown' ? state : null,
    globalDocument: global.document && typeof global.document === 'object' ? rec(global.document) : null,
    globalSource: typeof global.source === 'string' ? global.source : null,
    effective: readEffective(body.effective)
  };
}

/** The document the editor starts from: the saved policy, the inherited default for global, or an empty project document. */
export function savedDocument(scope: PolicyScopeName, view: PolicyView): PolicyDocument {
  if (view.head) return view.head.document;
  return scope === 'global' ? (view.globalDocument ?? { version: 1 }) : { version: 1 };
}

export function readValidation(data: unknown): PolicyValidation {
  const body = rec(data);
  return {
    valid: body.valid === true,
    errors: strings(body.errors),
    widenings: strings(body.widenings),
    weakenings: strings(body.weakenings),
    changes: readChanges(body.changes),
    effective: readEffective(body.effective),
    weakeningDigest: typeof body.weakeningDigest === 'string' && body.weakeningDigest ? body.weakeningDigest : null
  };
}

export function readChanges(value: unknown): PolicyChange[] {
  return arr(value).map((change) => ({
    path: textOf(change.path),
    before: change.before === null || change.before === undefined ? null : String(change.before),
    after: change.after === null || change.after === undefined ? null : String(change.after)
  }));
}

export function readHistory(data: unknown): PolicyHistory {
  const body = rec(data);
  return {
    revisions: arr(body.revisions).map((revision) => ({
      revisionId: textOf(revision.revisionId), version: Number(revision.version), createdAt: textOf(revision.createdAt),
      note: typeof revision.note === 'string' && revision.note ? revision.note : null,
      rollbackOf: typeof revision.rollbackOf === 'string' ? revision.rollbackOf : null
    })),
    headRevisionId: typeof body.headRevisionId === 'string' ? body.headRevisionId : null,
    nextBeforeVersion: typeof body.nextBeforeVersion === 'number' ? body.nextBeforeVersion : null
  };
}

export function readOverview(data: unknown): PolicyOverview {
  const body = rec(data);
  return {
    projects: arr(body.projects).map((entry) => ({
      projectId: textOf(entry.projectId),
      version: typeof rec(entry.head).version === 'number' ? rec(entry.head).version as number : null,
      orphaned: entry.orphaned === true
    })),
    projectsTruncated: body.projectsTruncated === true
  };
}

// ---------------------------------------------------------------- writes

/** The confirmation fields for a write: bound to the digest of the weakening list the owner saw. */
export function confirmation(weakeningDigest: string | null): { confirmWeakening: boolean; weakeningDigest?: string } {
  return weakeningDigest ? { confirmWeakening: true, weakeningDigest } : { confirmWeakening: false };
}

/** Weakenings without a digest cannot be confirmed (too many to show in full); the page explains instead of asking. */
export function unconfirmable(validation: PolicyValidation): boolean {
  return validation.weakenings.length > 0 && !validation.weakeningDigest;
}

/** The fence every write sends: the head version the page loaded (0 when nothing is saved yet). */
export const expectedVersion = (view: PolicyView) => view.head?.version ?? 0;

// ---------------------------------------------------------------- summaries

/** The effective advisor as one line. */
export function advisorSummary(advisor: Record<string, unknown> | undefined): string {
  const value = { ...POLICY_ADVISOR_DEFAULTS, ...(advisor ?? {}) };
  if (!value.enabled) return 'Off';
  return `On: escalates at risk ${String(value.riskThreshold)} or above, needs confidence ${String(value.minConfidence)}, otherwise ${POLICY_ADVISOR_FALLBACK_LABELS[String(value.fallback)] ?? String(value.fallback)}`;
}

/** The bound preset as one line. */
export function presetSummary(preset: PolicyPreset | null): string {
  return preset ? `${POLICY_PRESET_LABELS[preset]}: ${POLICY_PRESET_DESCRIPTIONS[preset]}` : 'None: interactive agents cannot ask for a preset';
}

/** The effective auto-merge opt-in as one line. */
export function autoMergeSummary(autoMerge: EffectivePolicy['autoMerge']): string {
  if (!autoMerge) return 'Off: no agent merges a pull request';
  const method = POLICY_MERGE_METHOD_LABELS[autoMerge.method];
  return autoMerge.requireApprovingReview
    ? `On (${method}): a full-autonomy run merges its pull request only after someone else approves its head commit, every required check is green on it and no review requests changes`
    : `On (${method}), without review: a full-autonomy run merges its pull request once every required check is green on its head commit and no review requests changes, with no human approval`;
}

/** What the advisor contributed to one gate decision, in words. The decision id is shown separately. */
export function decisionAdvisorSummary(advisor: unknown): string {
  if (!advisor || typeof advisor !== 'object') return 'Not required';
  const value = rec(advisor);
  const details = [
    typeof value.risk === 'number' ? `risk ${value.risk}` : '',
    typeof value.confidence === 'number' ? `confidence ${value.confidence}` : ''
  ].filter(Boolean).join(', ');
  if (value.consulted === true) return `Jev consulted: ${value.effect === 'escalate' ? 'escalated to a human' : 'no change'}${details ? ` (${details})` : ''}`;
  if (typeof value.fallbackReason === 'string' && value.fallbackReason) {
    const reason = POLICY_ADVISOR_REASON_LABELS[value.fallbackReason] ?? value.fallbackReason;
    const fallback = typeof value.fallback === 'string' && value.fallback ? `, falls back to ${POLICY_ADVISOR_FALLBACK_LABELS[value.fallback] ?? value.fallback}` : '';
    return `Jev not consulted (${reason})${fallback}${details ? `; ${details}` : ''}`;
  }
  return value.required === true ? 'Required before the action runs' : 'Not required';
}

export const DECISION_LABELS: Record<string, string> = { ALLOW: 'Allow', REQUIRE_APPROVAL: 'Requires approval', DENY: 'Deny' };
export const DECISION_TONES: Record<string, 'success' | 'warning' | 'danger'> = { ALLOW: 'success', REQUIRE_APPROVAL: 'warning', DENY: 'danger' };

/** The outcome of one action class in an effective policy, as the runner merged it. */
export function classOutcome(effective: EffectivePolicy, actionClass: string): { label: string; tone: 'success' | 'warning' | 'danger' | 'neutral'; rule: EffectiveRule | undefined } {
  const rule = effective.effects.find((entry) => entry.actionClass === actionClass);
  if (effective.hardDeny.includes(actionClass)) return { label: 'Hard deny', tone: 'danger', rule };
  if (!rule) return { label: 'Not allowed', tone: 'neutral', rule };
  if (rule.mandatoryApproval) return { label: 'Always approve', tone: 'warning', rule };
  return { label: effectLabel(rule.effect), tone: rule.effect === 'allow' ? 'success' : 'warning', rule };
}
