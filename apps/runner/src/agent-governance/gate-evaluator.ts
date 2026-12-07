import {
  AdvisorEffectSchema,
  AdvisorFallbackReasonSchema,
  forbiddenExecEnvKey,
  type AdvisorEffect,
  type AdvisorFallbackReason,
  type AgentActionClass,
  type AgentActionDescriptor,
  type AgentPlatformEffect,
  type CapabilityPreset,
  type EffectivePolicy,
  type GateContext,
  type GateDecision,
  type GateDecisionValue,
  type GateReason,
  type GateReasonCode,
  type GlobalExecutionPolicy,
  type PolicyScope,
  type ProjectExecutionPolicy,
  CAPABILITY_PRESET_CLASSES,
  CODING_LIMITS,
  narrowerPreset
} from '@cloud-harness/contracts';
import { AGENT_GOVERNANCE_PORTS_VERSION, type GateEvaluator as GateEvaluatorPort } from './ports.js';
import { analyzeCommand, DATA_ONLY_PROGRAMS, dataOnlyWritesFiles, DOCKER_PROGRAMS, isValidBranchName, leadingAssignmentNames, PRIVILEGE_PROGRAMS, programName, type GitPush } from './command-analysis.js';
import { isCiConfiguration, isDependencyManifest, isSecretPath, pathSegments } from './sensitive-paths.js';
import { actionFingerprint, commandAdmitted, listAdmits, normalizeWorkspacePath, resolveEffectivePolicy, scopeList } from './policy-merge.js';

/**
 * The single gate every agent action passes. `evaluateGate` is a pure function of the descriptor,
 * the policy snapshot and the runtime context: the Dashboard simulation, the effective-policy
 * preview and the execution broker all call it, so a preview cannot drift from enforcement.
 *
 * Precedence, evaluated in order (the first terminal outcome wins):
 *  1. Platform invariants (credentials, Docker, network escalation, paths outside the workspace, a
 *     container runtime or privilege tool in program position after unwrapping launchers, and an
 *     environment key that changes how programs start or names a credential) -> DENY
 *  2. Runtime facts: orphaned/unknown project, revoked grant, stale generation, stale policy, budget -> DENY
 *     2b. Capability preset ceiling: the narrower of the policy's bound preset and the preset the run was
 *     admitted under. A class the preset does not admit, a `research` command that is not read-only,
 *     or a change to a CI definition or secret file -> DENY
 *  3. Global hard-deny -> DENY
 *  4. Repository, branch, path, command, environment key, package and host scope (deny on a miss) -> DENY
 *  5. Class not in the global allowed classes -> DENY
 *  6. Project narrowing (project hard-deny, class removed) -> DENY
 *  7. Global or project mandatory approval -> REQUIRE_APPROVAL
 *  8. Effective rule (global default, or a project rule the merge accepted) -> ALLOW / REQUIRE_APPROVAL
 *  9. `advisor_or_approval`: REQUIRE_APPROVAL (`ADVISOR_UNAVAILABLE`) when the effective policy does not
 *     enable the advisor; REQUIRE_APPROVAL (`ADVISOR_REQUIRED`, pending) when it does and an advisor is
 *     available, which only `combineAdvisor`/`decide` with a valid, confident `no_change` turns into ALLOW;
 *     otherwise the policy's advisor fallback: REQUIRE_APPROVAL (`ADVISOR_UNAVAILABLE`) or DENY
 *     (`ADVISOR_FALLBACK_DENY`), with the reason the advisor is unavailable
 *
 * A command the analysis in `command-analysis.ts` cannot read completely is not a definite violation:
 * steps 2-9 still run, and anything short of DENY becomes a mandatory REQUIRE_APPROVAL with
 * `PLATFORM_COMMAND_UNANALYZABLE`, which no advisor answer and no project rule can lower.
 *
 * A command that runs `git push` is evaluated twice, as its declared class and as `publish_branch`, and
 * the stricter decision wins, so a push cannot escape a publish hard deny, approval or rule by being
 * declared as `test`, `read` or `vcs_local`.
 *
 * The descriptor's free-text `reason` is never read.
 */

export type GlobalPolicySnapshot = {
  revisionId: string | null;
  document: GlobalExecutionPolicy;
  source: 'stored' | 'default' | 'draft';
};

export type ProjectPolicySnapshot = {
  projectId: string;
  /** Whether Cloud Harness still knows this project for the principal. */
  state: 'active' | 'unknown';
  revisionId: string | null;
  document: ProjectExecutionPolicy | null;
  source: 'stored' | 'absent' | 'draft';
};

export type PolicySnapshot = {
  global: GlobalPolicySnapshot;
  /** `null` when the action has no project binding. */
  project: ProjectPolicySnapshot | null;
};

export type GateInput = {
  descriptor: AgentActionDescriptor;
  snapshot: PolicySnapshot;
  context?: GateContext | undefined;
  /**
   * True only when an advisor is configured for this principal and will be consulted. The policy must
   * enable the advisor as well; this alone never makes an action pending.
   */
  advisorAvailable?: boolean | undefined;
  /** Why the advisor is not available (`disabled` when omitted); recorded on the fallback decision. */
  advisorUnavailableReason?: AdvisorFallbackReason | undefined;
};

/**
 * What an advisor returned. `fallbackReason` marks an answer the advisor could not give (timeout, low
 * confidence, ...): the effect is then `escalate` and the policy's fallback applies.
 */
export type AdvisorAnswer = {
  effect: AdvisorEffect;
  decisionId?: string | null | undefined;
  risk?: number | null | undefined;
  confidence?: number | null | undefined;
  fallbackReason?: AdvisorFallbackReason | null | undefined;
};

type AdvisorRecord = GateDecision['advisor'];
const NO_ADVISOR: AdvisorRecord = { required: false, consulted: false, effect: null, decisionId: null, risk: null, confidence: null, fallbackReason: null, fallback: null, minConfidence: null };

type Verdict = { decision: GateDecisionValue; code: GateReasonCode; source: GateReason['source']; detail: string; rule?: string };


const PLATFORM_EFFECT_CODES: Record<AgentPlatformEffect, GateReasonCode> = {
  credential_access: 'PLATFORM_CREDENTIAL_ACCESS',
  docker_access: 'PLATFORM_DOCKER_ACCESS',
  network_escalation: 'PLATFORM_NETWORK_ESCALATION',
  outside_workspace: 'PLATFORM_OUTSIDE_WORKSPACE',
  privilege_escalation: 'PLATFORM_PRIVILEGE_ESCALATION'
};
const BRANCH_CLASSES = new Set<AgentActionClass>(['publish_branch', 'open_pr', 'merge', 'update_branch']);
const BRANCH_CHECKED_CLASSES = new Set<AgentActionClass>(['publish_branch', 'open_pr', 'vcs_local', 'merge', 'update_branch']);

function escapesWorkspace(path: string): boolean {
  return path.startsWith('/') || /^[A-Za-z]:/u.test(path) || path.includes('\\') || path.split('/').includes('..');
}

/** `verdict` is a definite platform DENY; `unanalyzable` (the reason) forces a mandatory approval. */
type Inspection = { verdict?: Verdict | undefined; unanalyzable?: string | undefined; pushes: GitPush[]; segments?: string[][] | undefined };

const unanalyzable = (detail: string): Verdict => ({ decision: 'REQUIRE_APPROVAL', code: 'PLATFORM_COMMAND_UNANALYZABLE', source: 'platform', detail });

/** Step 1, plus the `git push` invocations the command runs. A failure here is unanalyzable, never a crash. */
function inspect(descriptor: AgentActionDescriptor): Inspection {
  try {
    return inspectUnchecked(descriptor);
  } catch {
    return { unanalyzable: 'the command could not be analysed', pushes: [] };
  }
}

/**
 * Step 1. The broker's own classification, plus what the descriptor itself proves: a definite DENY,
 * or the mandatory REQUIRE_APPROVAL of a command that cannot be analysed.
 */
export function platformViolation(descriptor: AgentActionDescriptor): Verdict | undefined {
  const inspection = inspect(descriptor);
  return inspection.verdict ?? (inspection.unanalyzable ? unanalyzable(inspection.unanalyzable) : undefined);
}

function inspectUnchecked(descriptor: AgentActionDescriptor): Inspection {
  const effect = descriptor.platformEffects[0];
  if (effect) {
    return { verdict: { decision: 'DENY', code: PLATFORM_EFFECT_CODES[effect], source: 'platform', detail: `the platform never permits ${effect.replaceAll('_', ' ')}` }, pushes: [] };
  }
  // An update push moves a branch that already exists, so it is confined to the runner's own `agent/`
  // branches whatever the policy's branch prefixes say, and it never carries a command or paths of its own.
  if (descriptor.actionClass === 'update_branch'
    && (!descriptor.branch?.startsWith(CODING_LIMITS.branchPrefix) || descriptor.command !== undefined || (descriptor.paths?.length ?? 0) > 0)) {
    return { verdict: { decision: 'DENY', code: 'BRANCH_OUT_OF_SCOPE', source: 'platform', detail: `an update push only moves a runner-owned ${CODING_LIMITS.branchPrefix} branch` }, pushes: [] };
  }
  for (const path of descriptor.paths ?? []) {
    if (escapesWorkspace(path)) return { verdict: { decision: 'DENY', code: 'PLATFORM_OUTSIDE_WORKSPACE', source: 'platform', detail: 'a path leaves the workspace' }, pushes: [] };
    if (descriptor.actionClass !== 'read' && normalizeWorkspacePath(path).split('/').includes('.git')) {
      return { verdict: { decision: 'DENY', code: 'PLATFORM_PROTECTED_PATH', source: 'platform', detail: 'repository metadata (.git) is runner-owned' }, pushes: [] };
    }
  }
  // Inline assignments are governed by the command analysis below, which allows only its safe list.
  const inline = new Set(leadingAssignmentNames(descriptor.command ?? []));
  for (const key of descriptor.envKeys ?? []) {
    // The reason names the rule, never a value: the descriptor carries key names only.
    if (!inline.has(key) && forbiddenExecEnvKey(key) !== null) return { verdict: { decision: 'DENY', code: 'PLATFORM_ENV_FORBIDDEN', source: 'platform', detail: 'an environment key is one the platform never lets a command set' }, pushes: [] };
  }
  const argv = descriptor.command ?? [];
  if (argv.length === 0) return { pushes: [] };
  // Every program the argv runs, looking through launchers; a shell string is never read. The segments
  // read before an analysis failure still count, so a definite match denies even then.
  const analysis = analyzeCommand(argv);
  const definite = definitePlatformAccess(analysis.segments);
  if (definite) return { verdict: definite, pushes: analysis.pushes };
  return analysis.ok ? { pushes: analysis.pushes, segments: analysis.segments } : { unanalyzable: `the command cannot be analysed: ${analysis.reason}`, pushes: analysis.pushes };
}

/**
 * A container runtime or privilege tool in program position, or the Docker socket handed to a
 * program that is not data-only (`curl --unix-socket .../docker.sock`). A name elsewhere in the
 * arguments is not definite; the analysis reports it as unanalyzable instead.
 */
function definitePlatformAccess(segments: readonly string[][]): Verdict | undefined {
  const programs = segments.map((segment) => programName(segment[0] ?? ''));
  // The exemption for data-only programs (`grep docker.sock docs/`) is safe only because that list
  // holds no tool that can run another program; `runsAnotherProgram` gates every such option.
  const socket = segments.some((segment) => !DATA_ONLY_PROGRAMS.has(programName(segment[0] ?? '')) && segment.some((word) => word.includes('docker.sock')));
  if (socket || programs.some((program) => DOCKER_PROGRAMS.has(program))) {
    return { decision: 'DENY', code: 'PLATFORM_DOCKER_ACCESS', source: 'platform', detail: 'container runtimes are never reachable from an agent' };
  }
  if (programs.some((program) => PRIVILEGE_PROGRAMS.has(program))) {
    return { decision: 'DENY', code: 'PLATFORM_PRIVILEGE_ESCALATION', source: 'platform', detail: 'privilege changes are never permitted' };
  }
  return undefined;
}

/**
 * Step 2b. The preset bounding this action: the policy's bound preset, narrowed by the preset the run was
 * admitted under. Neither can widen the other, and with neither there is no ceiling. The source names
 * who set the binding ceiling, so a decision explains whether the owner or the caller narrowed it.
 */
function presetViolation(input: GateInput, effective: EffectivePolicy, actionClass: AgentActionClass, inspection: Inspection): Verdict | undefined {
  const preset = narrowerPreset(effective.preset, input.context?.preset);
  if (!preset) return undefined;
  const source: GateReason['source'] = preset !== effective.preset ? 'runtime' : input.snapshot.global.document.preset === preset ? 'global' : 'project';
  const rule = `preset.${preset}`;
  if (!CAPABILITY_PRESET_CLASSES[preset].includes(actionClass)) {
    return { decision: 'DENY', code: 'PRESET_CLASS_EXCLUDED', source, detail: `the ${preset} preset does not admit ${actionClass}`, rule };
  }
  const { descriptor } = input;
  // The broker classifies only npm-family manifests as package_install. Under a preset, a change to any
  // ecosystem's dependency manifest, lockfile or registry configuration counts as one, which no preset admits.
  if (actionClass !== 'read' && (descriptor.paths ?? []).some((path) => isDependencyManifest(pathSegments(normalizeWorkspacePath(path))))) {
    return { decision: 'DENY', code: 'PRESET_CLASS_EXCLUDED', source, detail: `the ${preset} preset does not admit package_install (a dependency manifest)`, rule };
  }
  if (actionClass !== 'read' && (descriptor.paths ?? []).some((path) => {
    const parts = pathSegments(normalizeWorkspacePath(path));
    return isCiConfiguration(parts) || isSecretPath(parts);
  })) {
    return { decision: 'DENY', code: 'PRESET_PROTECTED_PATH', source, detail: `the ${preset} preset never changes CI definitions or secret files`, rule };
  }
  if (descriptor.command && !readOnlyCommandAllowed(preset, inspection)) {
    return { decision: 'DENY', code: 'PRESET_COMMAND_EXCLUDED', source, detail: `the ${preset} preset runs only read-only commands`, rule };
  }
  return undefined;
}

/**
 * `research` runs only data-only programs that write no file (no `sort -o`, no `uniq IN OUT`), and
 * only when the analysis read the whole command. A command descriptor names no paths, so a write
 * here would also escape the protected-path check.
 */
function readOnlyCommandAllowed(preset: CapabilityPreset, inspection: Inspection): boolean {
  if (preset !== 'research') return true;
  const segments = inspection.segments;
  return segments !== undefined && segments.length > 0 && inspection.pushes.length === 0
    && segments.every((segment) => DATA_ONLY_PROGRAMS.has(programName(segment[0] ?? '')) && !dataOnlyWritesFiles(segment));
}

/** Step 2. Facts that only exist at execution time. */
function runtimeViolation(input: GateInput, effective: EffectivePolicy): Verdict | undefined {
  const { snapshot, context } = input;
  const project = snapshot.project;
  if (project && project.state === 'unknown') {
    return project.document
      ? { decision: 'DENY', code: 'PROJECT_POLICY_ORPHANED', source: 'runtime', detail: 'the project this policy belongs to no longer exists' }
      : { decision: 'DENY', code: 'PROJECT_UNKNOWN', source: 'runtime', detail: 'the bound project is not known to Cloud Harness' };
  }
  if (context?.revoked) return { decision: 'DENY', code: 'GRANT_REVOKED', source: 'runtime', detail: 'the grant for this run was revoked' };
  const generation = context?.workspaceGeneration;
  if (generation && generation.pinned !== generation.current) {
    return { decision: 'DENY', code: 'GENERATION_STALE', source: 'runtime', detail: `workspace generation ${generation.pinned} is no longer current` };
  }
  const pinned = context?.pinned;
  if (pinned && (pinned.globalRevisionId !== snapshot.global.revisionId || pinned.projectRevisionId !== (project?.revisionId ?? null))) {
    return { decision: 'DENY', code: 'POLICY_STALE', source: 'runtime', detail: 'the policy changed after this run was admitted' };
  }
  const usage = context?.usage;
  if (usage) {
    const limits: Array<[number | undefined, number, string]> = [
      [usage.costMicros, effective.budget.maxCostMicrosPerRun, 'cost'],
      [usage.inputTokens, effective.budget.maxInputTokensPerRun, 'input tokens'],
      [usage.outputTokens, effective.budget.maxOutputTokensPerRun, 'output tokens'],
      [usage.elapsedSeconds, effective.budget.maxRunSeconds, 'run time'],
      [usage.concurrentRuns, effective.budget.maxConcurrentRuns, 'concurrent runs']
    ];
    for (const [used, limit, label] of limits) {
      if (used !== undefined && used >= limit) return { decision: 'DENY', code: 'BUDGET_EXHAUSTED', source: 'runtime', detail: `${label} reached the limit of ${limit}` };
    }
  }
  return undefined;
}

/**
 * Step 8b. A project recipe runs without a further approval only when the owner approved exactly this
 * recipe: same name, same argv, and the manifest digest the runner computed when it built the command.
 * Anything else (no pin, a changed manifest, another argv, a class other than `test`) needs approval.
 * The step comes after every deny and mandatory approval, so a recipe never lowers those, and a matching
 * pin is only a stand-in for the command list: the class rule (approval or advisor) still applies after it.
 */
function recipeVerdict(input: GateInput): Verdict {
  const { descriptor } = input;
  const recipe = descriptor.recipe;
  const pin = input.context?.recipePin;
  const sameArgv = pin !== null && pin !== undefined && descriptor.command !== undefined
    && pin.argv.length === descriptor.command.length && pin.argv.every((token, index) => token === descriptor.command?.[index]);
  if (recipe && descriptor.actionClass === 'test' && pin && pin.name === recipe.name && pin.manifestDigest === recipe.manifestDigest && sameArgv) {
    return { decision: 'ALLOW', code: 'RECIPE_APPROVED', source: 'runtime', detail: `the owner approved the ${recipe.name} recipe for this manifest`, rule: `recipe.${recipe.name}` };
  }
  const detail = !pin ? `the ${recipe?.name ?? 'requested'} recipe has no owner approval`
    : `the ${recipe?.name ?? 'requested'} recipe changed since the owner approved it`;
  return { decision: 'REQUIRE_APPROVAL', code: 'RECIPE_APPROVAL_REQUIRED', source: 'runtime', detail, rule: `recipe.${recipe?.name ?? 'unknown'}` };
}

/** Step 4. Deny on any miss; a class that needs a target and has none is denied too. */
function scopeViolation(
  descriptor: AgentActionDescriptor,
  actionClass: AgentActionClass,
  pushes: readonly GitPush[],
  scope: PolicyScope,
  source: 'global' | 'project'
): Verdict | undefined {
  const deny = (code: GateReasonCode, detail: string): Verdict => ({ decision: 'DENY', code, source, detail, rule: `${source}.scope` });
  if (!listAdmits('repositories', scope.repositories, descriptor.repository)) return deny('REPOSITORY_OUT_OF_SCOPE', `${source} repositories do not include this repository`);
  if ((BRANCH_CLASSES.has(actionClass) || pushes.length > 0) && !descriptor.branch) return deny('BRANCH_REQUIRED', `${pushes.length > 0 ? 'git push' : actionClass} must name its branch`);
  if (descriptor.branch && !isValidBranchName(descriptor.branch)) return deny('BRANCH_INVALID', 'the branch is not a valid git branch name');
  if (descriptor.branch && (BRANCH_CHECKED_CLASSES.has(actionClass) || pushes.length > 0) && !listAdmits('branchPrefixes', scope.branchPrefixes, descriptor.branch)) {
    return deny('BRANCH_OUT_OF_SCOPE', `${source} branch prefixes do not include this branch`);
  }
  for (const push of pushes) {
    if (push.implicit) return deny('BRANCH_REQUIRED', 'git push must name its refspec; without one git configuration decides what is pushed');
    if (push.broad) return deny('BRANCH_OUT_OF_SCOPE', 'git push may only update named branches (no --all, --mirror, --tags or deletions)');
    for (const destination of push.destinations) {
      if (!isValidBranchName(destination)) return deny('BRANCH_INVALID', 'a git push destination is not a valid branch name');
      if (destination !== descriptor.branch || !listAdmits('branchPrefixes', scope.branchPrefixes, destination)) {
        return deny('BRANCH_OUT_OF_SCOPE', `git push must target the declared branch inside the ${source} branch prefixes`);
      }
    }
  }
  if (actionClass === 'edit' && !(descriptor.paths?.length)) return deny('PATH_REQUIRED', 'edit must name the paths it changes');
  for (const path of descriptor.paths ?? []) {
    if (!listAdmits('pathScopes', scope.pathScopes, path)) return deny('PATH_OUT_OF_SCOPE', `${source} path scopes do not include a requested path`);
  }
  if (actionClass === 'test' && !descriptor.command) return deny('COMMAND_REQUIRED', 'test must name its command');
  // A recipe command is admitted by the owner's recipe approval (the recipe step), not by the command scope.
  if (descriptor.command && !descriptor.recipe && !commandAdmitted(scope.commands, descriptor.command)) return deny('COMMAND_NOT_ALLOWED', `${source} commands do not include this command`);
  const envKeys = scopeList(scope, 'envKeys');
  // Without an explicit list, an inline assignment keeps the command analysis's safe list; a policy that
  // sets `envKeys` narrows inline assignments exactly as it narrows `env`.
  const inline = scope.envKeys === undefined ? new Set(leadingAssignmentNames(descriptor.command ?? [])) : new Set<string>();
  for (const key of descriptor.envKeys ?? []) {
    if (inline.has(key)) continue;
    if (!listAdmits('envKeys', envKeys, key)) return deny('ENV_NOT_ALLOWED', `${source} environment keys do not include a requested key`);
  }
  if (actionClass === 'package_install') {
    const requested = descriptor.package;
    if (!requested) return deny('PACKAGE_REQUIRED', 'package_install must name its package');
    if (!listAdmits('packages', scope.packages, `${requested.ecosystem}:${requested.name}`)) return deny('PACKAGE_NOT_ALLOWED', `${source} packages do not include this package`);
    if (!listAdmits('registries', scope.registries, requested.registry)) return deny('REGISTRY_NOT_ALLOWED', `${source} registries do not include this registry`);
  }
  if (actionClass === 'network') {
    if (!descriptor.host) return deny('HOST_REQUIRED', 'network must name its host');
    if (!listAdmits('networkHosts', scope.networkHosts, descriptor.host)) return deny('HOST_NOT_ALLOWED', `${source} network hosts do not include this host`);
  }
  return undefined;
}

function projectSource(snapshot: PolicySnapshot): GateDecision['policy']['projectSource'] {
  const project = snapshot.project;
  if (!project) return 'none';
  if (project.state === 'unknown') return project.document ? 'orphaned' : 'unknown';
  return project.source;
}

/** Orders decisions by strictness; a pending advisor decision is weaker than a plain approval because it can clear. */
function strictness(decision: GateDecision): number {
  if (decision.decision === 'DENY') return 4;
  if (decision.decision === 'REQUIRE_APPROVAL') return isAdvisorPending(decision) ? 2 : 3;
  return 0;
}

/**
 * What a decision is actually about: the class whose rule produced it (`publish_branch` when a
 * declared `test`, `read` or `vcs_local` runs `git push` and the publish evaluation is the stricter
 * one) and whether the command runs `git push` at all. An advisor is told this, not only the
 * declared class.
 */
export type GateSubject = { actionClass: AgentActionClass; gitPush: boolean };

export type GateEvaluation = { decision: GateDecision; subject: GateSubject };

/** `evaluateGate` together with the subject of the decision it returns. */
export function evaluateGateSubject(input: GateInput): GateEvaluation {
  const inspection = inspect(input.descriptor);
  const gitPush = inspection.pushes.length > 0;
  const declared = evaluateAs(input, input.descriptor.actionClass, inspection);
  let evaluation: GateEvaluation = { decision: declared, subject: { actionClass: input.descriptor.actionClass, gitPush } };
  // On a tie the publish evaluation wins, so the subject names the class a human would approve.
  if (!inspection.verdict && gitPush && input.descriptor.actionClass !== 'publish_branch') {
    const publish = evaluateAs(input, 'publish_branch', inspection);
    if (strictness(publish) >= strictness(declared)) evaluation = { decision: publish, subject: { actionClass: 'publish_branch', gitPush } };
  }
  return inspection.unanalyzable
    ? { ...evaluation, decision: requireUnanalyzableApproval(evaluation.decision, inspection.unanalyzable) }
    : evaluation;
}

export function evaluateGate(input: GateInput): GateDecision {
  return evaluateGateSubject(input).decision;
}

/**
 * An unanalyzable command needs a human: anything short of DENY (a hard deny, a scope deny or the
 * publish evaluation of a detected push) becomes REQUIRE_APPROVAL. It is not advisor-pending, so
 * `combineAdvisor` keeps it, and it is applied after the merge, so no project rule lowers it.
 */
function requireUnanalyzableApproval(decision: GateDecision, reason: string): GateDecision {
  if (decision.decision === 'DENY') return decision;
  return {
    ...decision,
    decision: 'REQUIRE_APPROVAL',
    reasonCode: 'PLATFORM_COMMAND_UNANALYZABLE',
    reasons: [{ code: 'PLATFORM_COMMAND_UNANALYZABLE' as const, source: 'platform' as const, detail: reason.slice(0, 300) }, ...decision.reasons].slice(0, 50),
    matchedRules: ['platform', ...decision.matchedRules].slice(0, 50),
    advisor: { ...decision.advisor, required: false }
  };
}

/** Steps 1-9 for one action class. The decision always reports the descriptor's declared class. */
function evaluateAs(input: GateInput, actionClass: AgentActionClass, inspection: Inspection): GateDecision {
  const { descriptor, snapshot } = input;
  const global = snapshot.global.document;
  const project = snapshot.project?.state === 'active' ? snapshot.project.document : null;
  const effective = resolveEffectivePolicy(global, project);
  const reasons: GateReason[] = [];
  const matchedRules: string[] = [];
  if (snapshot.global.source === 'default') reasons.push({ code: 'GLOBAL_POLICY_DEFAULT', source: 'default', detail: 'no global policy is saved; the read-only default applies' });
  if (snapshot.project?.state === 'active' && !snapshot.project.document) reasons.push({ code: 'PROJECT_POLICY_ABSENT', source: 'default', detail: 'the project has no policy; the global policy applies alone' });
  if (effective.ignoredProjectFields.length > 0) {
    reasons.push({ code: 'PROJECT_WIDENING_IGNORED', source: 'project', detail: `${effective.ignoredProjectFields.length} project field(s) would widen the global policy and were ignored` });
  }

  const finish = (verdict: Verdict, advisor: Partial<AdvisorRecord> = {}): GateDecision => {
    reasons.unshift({ code: verdict.code, source: verdict.source, detail: verdict.detail.slice(0, 300) });
    if (verdict.rule) matchedRules.unshift(verdict.rule);
    return {
      version: 1,
      decision: verdict.decision,
      reasonCode: verdict.code,
      reasons: reasons.slice(0, 50),
      matchedRules: matchedRules.slice(0, 50),
      actionClass: descriptor.actionClass,
      policy: {
        globalRevisionId: snapshot.global.revisionId,
        globalSource: snapshot.global.source,
        projectId: snapshot.project?.projectId ?? null,
        projectRevisionId: snapshot.project?.revisionId ?? null,
        projectSource: projectSource(snapshot)
      },
      inputFingerprint: actionFingerprint(descriptor),
      advisor: { ...NO_ADVISOR, ...advisor },
      approval: { ttlSeconds: effective.approval.ttlSeconds, approverRoles: [...effective.approval.approverRoles] }
    };
  };

  if (inspection.verdict) return finish({ ...inspection.verdict, rule: 'platform' });
  const runtime = runtimeViolation(input, effective);
  if (runtime) return finish({ ...runtime, rule: 'runtime' });
  const preset = presetViolation(input, effective, actionClass, inspection);
  if (preset) return finish(preset);
  if (global.hardDeny.includes(actionClass)) {
    return finish({ decision: 'DENY', code: 'GLOBAL_HARD_DENY', source: 'global', detail: `the global policy hard-denies ${actionClass}`, rule: `global.hardDeny.${actionClass}` });
  }
  const scope = scopeViolation(descriptor, actionClass, inspection.pushes, global.scope, 'global') ?? scopeViolation(descriptor, actionClass, inspection.pushes, effective.scope, 'project');
  if (scope) return finish(scope);
  if (!global.allowedActionClasses.includes(actionClass)) {
    return finish({ decision: 'DENY', code: 'ACTION_CLASS_NOT_ALLOWED', source: snapshot.global.source === 'default' ? 'default' : 'global', detail: `the global policy does not allow ${actionClass}`, rule: 'global.allowedActionClasses' });
  }
  if (project?.hardDeny?.includes(actionClass)) {
    return finish({ decision: 'DENY', code: 'PROJECT_HARD_DENY', source: 'project', detail: `the project policy denies ${actionClass}`, rule: `project.hardDeny.${actionClass}` });
  }
  if (!effective.allowedActionClasses.includes(actionClass)) {
    return finish({ decision: 'DENY', code: 'PROJECT_CLASS_REMOVED', source: 'project', detail: `the project policy does not allow ${actionClass}`, rule: 'project.allowedActionClasses' });
  }
  // Merging needs the project's own explicit opt-in on top of every rule: no global default, preset or
  // approval can stand in for it.
  if (actionClass === 'merge' && !effective.autoMerge) {
    return finish({ decision: 'DENY', code: 'AUTO_MERGE_NOT_ENABLED', source: project ? 'project' : 'global', detail: 'merge needs the project auto-merge opt-in', rule: 'project.autoMerge' });
  }
  if (global.mandatoryApproval.includes(actionClass)) {
    return finish({ decision: 'REQUIRE_APPROVAL', code: 'MANDATORY_APPROVAL', source: 'global', detail: `the global policy always requires approval for ${actionClass}`, rule: `global.mandatoryApproval.${actionClass}` });
  }
  if (effective.mandatoryApproval.includes(actionClass)) {
    return finish({ decision: 'REQUIRE_APPROVAL', code: 'PROJECT_MANDATORY_APPROVAL', source: 'project', detail: `the project policy always requires approval for ${actionClass}`, rule: `project.mandatoryApproval.${actionClass}` });
  }
  // A recipe pin stands in for the command list only: without a matching pin the recipe needs approval,
  // and with one the class rule below still applies, so a rule that asks for approval or the advisor wins.
  const recipe = descriptor.recipe ? recipeVerdict(input) : null;
  if (recipe && recipe.decision !== 'ALLOW') return finish(recipe);
  const rule = effective.effects.find((entry) => entry.actionClass === actionClass);
  // The merge returns an effect for every allowed class; a missing one would be a merge defect, so fail closed.
  if (!rule) return finish({ decision: 'DENY', code: 'ACTION_CLASS_NOT_ALLOWED', source: 'global', detail: `no effect resolved for ${actionClass}` });
  const ruleName = `${rule.source}.${rule.source === 'project' ? 'rules' : 'defaults'}.${actionClass}`;
  if (rule.effect === 'allow' && recipe) return finish(recipe);
  if (rule.effect === 'allow') return finish({ decision: 'ALLOW', code: 'RULE_ALLOW', source: rule.source, detail: `${actionClass} is allowed by the ${rule.source} policy`, rule: ruleName });
  if (rule.effect === 'require_approval') {
    return finish({ decision: 'REQUIRE_APPROVAL', code: 'RULE_REQUIRE_APPROVAL', source: rule.source, detail: `${actionClass} requires approval under the ${rule.source} policy`, rule: ruleName });
  }
  const advisorPolicy = effective.advisor;
  if (!advisorPolicy.enabled) {
    return finish({ decision: 'REQUIRE_APPROVAL', code: 'ADVISOR_UNAVAILABLE', source: rule.source, detail: `${actionClass} is discretionary and the policy does not enable the advisor`, rule: ruleName });
  }
  if (input.advisorAvailable) {
    return finish(
      { decision: 'REQUIRE_APPROVAL', code: 'ADVISOR_REQUIRED', source: rule.source, detail: `${actionClass} is discretionary and must be cleared by the advisor`, rule: ruleName },
      { required: true, fallback: advisorPolicy.fallback, minConfidence: advisorPolicy.minConfidence }
    );
  }
  // The policy relies on an advisor this instance or principal cannot reach: its conservative fallback applies.
  const fallbackReason = AdvisorFallbackReasonSchema.catch('disabled').parse(input.advisorUnavailableReason ?? 'disabled');
  const fallback = { fallback: advisorPolicy.fallback, fallbackReason };
  return advisorPolicy.fallback === 'deny'
    ? finish({ decision: 'DENY', code: 'ADVISOR_FALLBACK_DENY', source: rule.source, detail: `${actionClass} is discretionary, the advisor is unavailable (${fallbackReason}) and the policy denies on fallback`, rule: ruleName }, fallback)
    : finish({ decision: 'REQUIRE_APPROVAL', code: 'ADVISOR_UNAVAILABLE', source: rule.source, detail: `${actionClass} is discretionary and the advisor is unavailable (${fallbackReason})`, rule: ruleName }, fallback);
}

/** True for the one decision an advisor may clear: discretionary, advisor required, not yet consulted. */
export function isAdvisorPending(decision: GateDecision): boolean {
  return decision.decision === 'REQUIRE_APPROVAL' && decision.reasonCode === 'ADVISOR_REQUIRED' && decision.advisor.required && !decision.advisor.consulted;
}

const unit = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1 ? value : null);

/** The advisor record an answer produces. A malformed answer records nothing but its failure. */
function advisorRecord(decision: GateDecision, answer: AdvisorAnswer | null): AdvisorRecord {
  const parsed = AdvisorEffectSchema.safeParse(answer?.effect);
  const base = { ...NO_ADVISOR, required: decision.advisor.required, fallback: decision.advisor.fallback, minConfidence: decision.advisor.minConfidence };
  if (answer === null) return { ...base, fallbackReason: 'unavailable' };
  if (!parsed.success) return { ...base, fallbackReason: 'invalid_answer' };
  const confidence = unit(answer.confidence);
  let reported = answer.fallbackReason === null || answer.fallbackReason === undefined ? null : AdvisorFallbackReasonSchema.catch('unavailable').parse(answer.fallbackReason);
  // The gate holds the policy's confidence floor itself: whichever advisor answered, a `no_change` below
  // it, or one that states no confidence at all, is a low-confidence fallback and clears nothing.
  if (reported === null && parsed.data === 'no_change' && base.minConfidence !== null && (confidence === null || confidence < base.minConfidence)) {
    reported = 'low_confidence';
  }
  return {
    ...base,
    consulted: reported === null,
    effect: parsed.data,
    decisionId: typeof answer.decisionId === 'string' ? answer.decisionId.slice(0, 200) : null,
    risk: unit(answer.risk),
    confidence,
    fallbackReason: reported
  };
}

/**
 * Applies an advisor answer.
 *
 * - A pending discretionary decision (`ADVISOR_REQUIRED`) becomes ALLOW only on a valid, confident
 *   `no_change`. Any other answer, no answer, a fallback or a malformed answer leaves it at
 *   REQUIRE_APPROVAL (`ADVISOR_ESCALATED`), or DENY (`ADVISOR_FALLBACK_DENY`) on a fallback when the
 *   policy's advisor fallback is `deny`.
 * - Every other decision is monotonic: `final = max(decision, advisor)` over ALLOW < REQUIRE_APPROVAL < DENY,
 *   so a hard deny, a scope deny, a mandatory approval or a rule approval is never lowered.
 */
export function combineAdvisor(decision: GateDecision, answer: AdvisorAnswer | null): GateDecision {
  const advisor = advisorRecord(decision, answer);
  const consulted = advisor.consulted;
  const escalate = (detail: string): GateDecision => ({
    ...decision,
    decision: 'REQUIRE_APPROVAL',
    reasonCode: 'ADVISOR_ESCALATED',
    advisor,
    reasons: [{ code: 'ADVISOR_ESCALATED' as const, source: 'advisor' as const, detail }, ...decision.reasons].slice(0, 50),
    matchedRules: ['advisor', ...decision.matchedRules].slice(0, 50)
  });
  if (isAdvisorPending(decision)) {
    if (consulted && advisor.effect === 'no_change') {
      return {
        ...decision,
        decision: 'ALLOW',
        reasonCode: 'ADVISOR_NO_CHANGE',
        advisor,
        reasons: [{ code: 'ADVISOR_NO_CHANGE' as const, source: 'advisor' as const, detail: 'the advisor cleared the discretionary action' }, ...decision.reasons].slice(0, 50),
        matchedRules: ['advisor', ...decision.matchedRules].slice(0, 50)
      };
    }
    if (advisor.fallbackReason !== null && decision.advisor.fallback === 'deny') {
      return {
        ...decision,
        decision: 'DENY',
        reasonCode: 'ADVISOR_FALLBACK_DENY',
        advisor,
        reasons: [{ code: 'ADVISOR_FALLBACK_DENY' as const, source: 'advisor' as const, detail: `the advisor gave no usable answer (${advisor.fallbackReason}) and the policy denies on fallback` }, ...decision.reasons].slice(0, 50),
        matchedRules: ['advisor', ...decision.matchedRules].slice(0, 50)
      };
    }
    return escalate(consulted
      ? 'the advisor asked for human approval'
      : `the advisor gave no usable answer (${advisor.fallbackReason ?? 'unavailable'}); approval is required`);
  }
  if (advisor.effect === null) return decision;
  if (advisor.effect === 'escalate' && decision.decision === 'ALLOW') return escalate('the advisor asked for human approval');
  return { ...decision, advisor };
}

/**
 * The whole gate in one call: evaluate, then apply the advisor when the decision is waiting for one.
 * `answer` is ignored for decisions that do not need an advisor and treated as no answer when absent,
 * so a caller that forgets to ask can never turn a pending decision into ALLOW.
 */
export function decide(input: GateInput, answer: AdvisorAnswer | null = null): GateDecision {
  const decision = evaluateGate(input);
  return isAdvisorPending(decision) ? combineAdvisor(decision, answer) : decision;
}

/** The pure evaluator behind the `GateEvaluator` port; simulation and the broker share this instance. */
export const PURE_GATE_EVALUATOR: GateEvaluatorPort = Object.freeze({
  contractVersion: AGENT_GOVERNANCE_PORTS_VERSION,
  evaluate: (input: GateInput) => evaluateGate(input),
  evaluateSubject: (input: GateInput) => evaluateGateSubject(input),
  combineAdvisor,
  decide
});