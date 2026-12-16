import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { ManagedDialog } from '@/components/ui/managed-dialog';
import { NativeSelect } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { modelsApi } from '@/features/models/models-api';
import type { ModelProfile } from '@/features/models/models-types';
import { repositoryName, type Workspace } from '@/features/workspaces/workspace-model';
import { ApiError, apiClient, ConflictError } from '@/lib/api-client';
import { bffPath, bffQuery } from '@/lib/bff-query';
import { RUNTIME_ACCOUNTS_READ, type RuntimeAccountList } from '@/features/runtime-accounts/runtime-accounts-model';
import { bffPrefix, mutationErrorText, useBffMutation } from '@/lib/bff-mutation';
import { formatCostMicros, formatNumber } from '@/lib/format';
import { useIdempotencyKey } from '@/lib/idempotency';
import { pageReadQuery } from '@/lib/page-read';
import {
  buildSpawnBody, defaultCaps, type DraftErrors, isWriteOperation, listPriceCostMicros, OPERATION_LABELS, type PermissionPreset,
  PRESET_LABELS, presetOperations, profileState, type RunAgentBody, type RunAgentDraft, SPAWNABLE_OPERATIONS, type SpawnableOperation,
  workspaceEligibility
} from './run-agent-model';
import {
  accountOptions, accountsApply, cliVersionText, DEFAULT_ENGINE, ENGINE_LABELS, engineChoiceErrors, engineState, type EngineKind, isNativeAccount,
  LAUNCH_OPTIONS_READ, type LaunchOptions, offeredEngines
} from './launch-engine-model';

type SpawnResult = { data?: { agentId?: string; status?: string; replayed?: boolean } };

const EMPTY_DRAFT: RunAgentDraft = { workspaceId: '', profileId: '', prompt: '', operations: [], ttlMinutes: '15', maxInputTokens: '', maxOutputTokens: '', maxCostUsd: '', runtime: DEFAULT_ENGINE, accountConnectionId: '' };

const STALE_PROFILE_TEXT = 'The profile changed, was disabled, or is not yours since you chose it. The profiles are reloaded: review the profile and try again. If an earlier attempt timed out, check the Agents list first: it may have started.';

/** The runner refuses a profile id or revision id that no longer names an ACTIVE profile of the caller. */
function isStaleProfileRefusal(error: unknown): boolean {
  return error instanceof ApiError && error.message === 'unknown agent model profile';
}

/** Operator-facing text for a refused spawn. The runner's admission refusals name their remedy. */
function spawnErrorText(error: unknown): string {
  if (isStaleProfileRefusal(error)) return STALE_PROFILE_TEXT;
  // A 409 here is an admission rule (network posture, idempotency, closed workspace), not an edit race.
  if (error instanceof ConflictError) return error.message;
  return mutationErrorText(error);
}

/**
 * "Run Pi agent": one bounded Pi run through `agent_spawn`, with a preview of exactly what it may
 * do and spend before anything starts. The draft lives in component state only (never browser
 * storage). While the dialog stays open, retrying the same request reuses its idempotency key, so a
 * lost answer cannot start a second agent; the key is renewed when the request changes or after the
 * server accepted it. Closing the dialog drops the key with the draft (the host mounts it only while
 * open, so every opening starts empty), so after a lost answer check the Agents list before starting
 * again. A request pinned to a profile revision that has since changed is refused, not replayed.
 */
export function RunAgentDialog({ open, onOpenChange, workspaceId: fixedWorkspaceId, onSpawned }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Set when launched from a workspace: the run targets that workspace only. */
  workspaceId?: string | undefined;
  onSpawned: (agentId: string, workspaceId: string) => void;
}) {
  const formId = useId();
  const [draft, setDraft] = useState<RunAgentDraft>(EMPTY_DRAFT);
  const [preset, setPreset] = useState<PermissionPreset>('read-only');
  const [profileQuery, setProfileQuery] = useState('');
  const [errors, setErrors] = useState<DraftErrors>({});
  const [preview, setPreview] = useState<RunAgentBody | null>(null);
  const idempotency = useIdempotencyKey();
  const keyedFor = useRef<string | null>(null);
  const [workspaceTouched, setWorkspaceTouched] = useState(false);
  const [staleProfile, setStaleProfile] = useState(false);
  const previewRef = useRef<HTMLElement>(null);
  const profileSelectRef = useRef<HTMLSelectElement>(null);
  const queryClient = useQueryClient();

  // From a workspace's own tab the dialog reads that workspace directly; otherwise it lists them.
  const workspacesRead = useQuery({ ...pageReadQuery('workspaces', {}), enabled: open && !fixedWorkspaceId });
  const workspaceRead = useQuery({ ...pageReadQuery('workspace', { workspaceId: fixedWorkspaceId ?? '' }), enabled: open && Boolean(fixedWorkspaceId) });
  const workspaceSource = fixedWorkspaceId ? workspaceRead : workspacesRead;
  const profilesRead = useQuery({ queryKey: ['bff', '/agent-model-profiles', {}], queryFn: () => modelsApi.profiles(), enabled: open });
  const gatewayRead = useQuery({ queryKey: ['bff', '/agent-model-config-status', {}], queryFn: () => modelsApi.status(), enabled: open, retry: false });
  // Which engines the instance runs, and its account switches. Without this read only the default engine is offered.
  const launchRead = useQuery({ ...bffQuery<LaunchOptions>(LAUNCH_OPTIONS_READ), enabled: open, retry: false });
  const launchOptions = launchRead.data?.data;
  const engines = offeredEngines(launchOptions);
  // Accounts are read only once a managed CLI engine is chosen; a Pi run is offered none.
  const managed = accountsApply(draft.runtime);
  const accountsRead = useQuery({ ...bffQuery<RuntimeAccountList>(RUNTIME_ACCOUNTS_READ), enabled: open && managed, retry: false });
  const accounts = useMemo(() => accountsRead.data?.data?.accounts ?? [], [accountsRead.data]);

  const workspaces = useMemo(() => {
    if (fixedWorkspaceId) {
      const detail = (workspaceRead.data as { data?: Workspace } | undefined)?.data;
      return detail ? [{ ...detail, workspaceId: fixedWorkspaceId }] : [];
    }
    const listed = ((workspacesRead.data as { data?: { workspaces?: Workspace[] } } | undefined)?.data?.workspaces ?? []);
    return listed.filter((workspace) => workspace.status === 'ACTIVE');
  }, [workspacesRead.data, workspaceRead.data, fixedWorkspaceId]);
  const profiles = useMemo(() => profilesRead.data ?? [], [profilesRead.data]);
  const profile: ModelProfile | undefined = profiles.find((candidate) => candidate.id === draft.profileId && profileState(candidate).selectable);
  const ceiling = profile?.activeRevision?.maxProxyOperations ?? [];
  const eligibleWorkspaces = workspaces.filter((workspace) => workspaceEligibility(workspace).eligible);
  // With exactly one eligible workspace (always the case from a workspace's own tab) it is preselected
  // until the operator picks one; clearing the choice then leaves it empty.
  const chosenWorkspaceId = workspaceTouched ? draft.workspaceId : draft.workspaceId || (eligibleWorkspaces.length === 1 ? eligibleWorkspaces[0]!.workspaceId : '');
  const selectedWorkspace = workspaces.find((workspace) => workspace.workspaceId === chosenWorkspaceId);

  const spawn = useBffMutation({
    mutationFn: ({ workspaceId, body }: { workspaceId: string; body: RunAgentBody }) =>
      apiClient.request<SpawnResult>(`${bffPath('workspaces', workspaceId)}/agents`, { method: 'POST', body }),
    invalidate: ({ workspaceId }) => ['/agents', `${bffPath('workspaces', workspaceId)}/agents`],
    successToast: (result, { body }) => (result.data?.replayed ? 'This run had already started' : `${ENGINE_LABELS[body.runtime ?? DEFAULT_ENGINE]} agent started`),
    onSuccess: (result, { workspaceId }) => {
      idempotency.renew();
      keyedFor.current = null;
      const agentId = result.data?.agentId;
      onOpenChange(false);
      if (typeof agentId === 'string') onSpawned(agentId, workspaceId);
    }
  });

  // Switching to the preview moves focus to it, so a screen reader announces what will run.
  useEffect(() => {
    if (preview) previewRef.current?.focus();
  }, [preview]);
  // After a stale-profile refusal the form returns with the reason; focus goes to the profile to review.
  useEffect(() => {
    if (staleProfile && !preview) profileSelectRef.current?.focus();
  }, [staleProfile, preview]);

  function update(next: Partial<RunAgentDraft>) {
    setDraft((current) => ({ ...current, ...next }));
    setPreview(null);
  }

  function chooseEngine(runtime: EngineKind) {
    update({ runtime, accountConnectionId: '' });
  }

  function chooseWorkspace(workspaceId: string) {
    setWorkspaceTouched(true);
    update({ workspaceId });
  }

  function chooseProfile(profileId: string) {
    const chosen = profiles.find((candidate) => candidate.id === profileId);
    const caps = defaultCaps(chosen);
    const operations = preset === 'custom'
      ? draft.operations.filter((operation) => (chosen?.activeRevision?.maxProxyOperations ?? []).includes(operation))
      : presetOperations(preset, chosen?.activeRevision?.maxProxyOperations ?? []).granted;
    update({ profileId, operations, ...caps });
  }

  function choosePreset(next: PermissionPreset) {
    setPreset(next);
    if (next !== 'custom') update({ operations: presetOperations(next, ceiling).granted });
    else setPreview(null);
  }

  function toggleOperation(operation: SpawnableOperation, checked: boolean) {
    update({ operations: checked ? [...draft.operations, operation] : draft.operations.filter((candidate) => candidate !== operation) });
  }

  function review() {
    const resolved = { ...draft, workspaceId: chosenWorkspaceId };
    const built = buildSpawnBody(resolved, profile, 'pending');
    const eligibility = selectedWorkspace ? workspaceEligibility(selectedWorkspace) : undefined;
    const nextErrors: DraftErrors = { ...(built.errors ?? {}) };
    if (eligibility && !eligibility.eligible) nextErrors.workspaceId = 'This workspace has network access. Agents run only in a workspace opened with No network.';
    Object.assign(nextErrors, engineChoiceErrors({ runtime: draft.runtime, accountConnectionId: draft.accountConnectionId, options: launchOptions, accounts, profile }));
    setErrors(nextErrors);
    setStaleProfile(false);
    if (built.body && Object.keys(nextErrors).length === 0) {
      const intent = JSON.stringify([chosenWorkspaceId, built.body]);
      if (keyedFor.current !== null && keyedFor.current !== intent) idempotency.renew();
      keyedFor.current = intent;
      setPreview({ ...built.body, idempotencyKey: idempotency.current() });
    }
  }

  async function start() {
    if (!preview) return;
    try {
      await spawn.mutateAsync({ workspaceId: chosenWorkspaceId, body: preview });
    } catch (error) {
      // Shown in the dialog; the same idempotency key is reused if the operator retries. A stale
      // profile cannot succeed on retry: reload the profiles and return to the form, so the next
      // review pins the profile's current revision (and so renews the key).
      if (isStaleProfileRefusal(error)) {
        setStaleProfile(true);
        setPreview(null);
        spawn.reset();
        void queryClient.invalidateQueries({ queryKey: bffPrefix('/agent-model-profiles') });
      }
    }
  }

  const presetDropped = preset !== 'custom' && profile ? presetOperations(preset, ceiling).dropped : [];
  const state = profile ? profileState(profile) : undefined;
  // The selected profile stays listed whatever the filter, so the select never shows a value it has no option for.
  const visibleProfiles = profiles.filter((candidate) => candidate.id === draft.profileId || `${candidate.displayName} ${candidate.id} ${candidate.activeRevision?.model ?? ''}`.toLowerCase().includes(profileQuery.trim().toLowerCase()));
  const operationsErrorId = `${formId}-operations-error`;
  const gateway = gatewayRead.data;
  const dirty = draft.prompt.length > 0;
  const listCost = preview && profile ? listPriceCostMicros(preview, profile) : undefined;
  const engineView = engines.find((view) => view.runtime === draft.runtime);
  const engineNote = engineView ? cliVersionText(engineView) : undefined;
  const accountChoices = accountOptions(accounts, draft.runtime, launchOptions, profile);
  const chosenAccount = accounts.find((candidate) => candidate.connectionId === draft.accountConnectionId);
  const nativeRun = isNativeAccount(accounts, draft.accountConnectionId);

  return (
    <ManagedDialog open={open} onOpenChange={onOpenChange} guard={{ dirty: dirty && !spawn.isPending, locked: spawn.isPending }} contentProps={{ className: 'sm:max-w-2xl' }}>
      <DialogHeader>
        <DialogTitle>{engines.length > 1 ? 'Run agent' : 'Run Pi agent'}</DialogTitle>
        <DialogDescription>
          A bounded run, not a persistent session: the agent works on one task within its time, token and cost caps, then stops.
          While it runs you can steer it or queue a follow-up message from its page; once it ends, start a new run.
        </DialogDescription>
      </DialogHeader>

      {preview && profile && selectedWorkspace ? (
        <section ref={previewRef} tabIndex={-1} aria-label="Spawn preview" className="grid gap-3 text-sm outline-none">
          <dl className="grid grid-cols-1 gap-x-4 gap-y-1 sm:grid-cols-[auto_1fr]">
            <dt className="text-muted-foreground">Workspace</dt>
            <dd>{repositoryName(selectedWorkspace.repositoryUrl)} <span className="text-muted-foreground">({selectedWorkspace.workspaceId}, No network)</span></dd>
            <dt className="text-muted-foreground">Model</dt>
            <dd>{profile.displayName} · {profile.activeRevision?.model} · {profile.activeRevision?.apiMode} <span className="text-muted-foreground">(revision {profile.activeRevisionId ?? 'current'})</span></dd>
            {preview.runtime ? (
              <>
                <dt className="text-muted-foreground">Engine</dt>
                <dd>{ENGINE_LABELS[preview.runtime]}{engineView?.cliVersion ? ` ${engineView.cliVersion}` : ''}</dd>
              </>
            ) : null}
            {preview.accountConnectionId ? (
              <>
                <dt className="text-muted-foreground">Account</dt>
                <dd>{chosenAccount?.displayLabel ?? preview.accountConnectionId} <span className="text-muted-foreground">({nativeRun ? 'subscription sign-in' : 'API key'})</span></dd>
              </>
            ) : null}
            <dt className="text-muted-foreground">Time limit</dt>
            <dd>{formatNumber(preview.ttlSeconds / 60)} minutes</dd>
            <dt className="text-muted-foreground">Token caps</dt>
            <dd>{formatNumber(preview.maxInputTokens)} input · {formatNumber(preview.maxOutputTokens)} output</dd>
            <dt className="text-muted-foreground">Cost ceiling</dt>
            <dd>
              The run is stopped at the {formatCostMicros(preview.maxCostMicros)} cost cap.
              <span className="text-muted-foreground">
                {listCost === undefined
                  ? ' This revision has no list price, so the token caps are not priced.'
                  : ` At this revision's list prices the token caps cost at most ${formatCostMicros(listCost)}.`}
                {' The gateway charges a provider-reported cost instead when it is higher, so usage is an estimate.'}
                {nativeRun ? ' This run uses a subscription sign-in, which talks to its provider directly: the Model Gateway does not meter it, so the token and cost caps are not enforced by the gateway.' : ''}
              </span>
            </dd>
          </dl>
          <div className="grid gap-1">
            <p className="font-medium">The agent may</p>
            <ul aria-label="Granted operations" className="list-disc pl-5">
              {preview.proxyOperations.map((operation) => (
                <li key={operation}>{OPERATION_LABELS[operation]}{isWriteOperation(operation) ? <span className="text-muted-foreground"> (changes files)</span> : null}</li>
              ))}
            </ul>
            <p className="text-xs text-muted-foreground">Nothing else: no shell, no network, no secrets. The runner also applies the execution policy and refuses anything above the profile.</p>
          </div>
          {spawn.isError ? <p role="alert" className="text-sm text-destructive">{spawnErrorText(spawn.error)}</p> : null}
        </section>
      ) : (
        <form id={formId} className="grid gap-4" noValidate onSubmit={(event) => { event.preventDefault(); review(); }}>
          <Field
            label="Workspace"
            error={errors.workspaceId}
            description={eligibleWorkspaces.length === 0 && workspaceSource.isSuccess
              ? <>No workspace can run an agent. Agents run only in an active workspace opened with network <strong>No network</strong>; <Link to="/workspaces" className="underline">open one from Workspaces</Link>.</>
              : 'Agents run only in an active workspace opened with network No network.'}
          >
            <NativeSelect value={chosenWorkspaceId} onChange={(event) => chooseWorkspace(event.target.value)} disabled={workspaceSource.isPending}>
              <option value="">{workspaceSource.isPending ? 'Loading workspaces…' : 'Choose a workspace'}</option>
              {workspaces.map((workspace) => {
                const eligibility = workspaceEligibility(workspace);
                return (
                  <option key={workspace.workspaceId} value={workspace.workspaceId} disabled={!eligibility.eligible}>
                    {repositoryName(workspace.repositoryUrl)} · {workspace.workspaceId}{eligibility.eligible ? '' : ` (${eligibility.reason})`}
                  </option>
                );
              })}
            </NativeSelect>
          </Field>

          <div className="grid gap-2">
            <Field label="Find a profile" optional>
              <Input value={profileQuery} onChange={(event) => setProfileQuery(event.target.value)} autoComplete="off" placeholder="Name, id or model" />
            </Field>
            <Field
              label="Model profile"
              error={errors.profileId}
              description={profilesRead.isSuccess && !profiles.some((candidate) => profileState(candidate).selectable)
                ? <>No active profile. Create or activate one on <Link to="/models" className="underline">Models &amp; Budgets</Link>.</>
                : state?.warning ?? 'Only ACTIVE profiles can run an agent. The run is pinned to the profile\'s current revision.'}
            >
              <NativeSelect ref={profileSelectRef} value={draft.profileId} onChange={(event) => chooseProfile(event.target.value)} disabled={profilesRead.isPending}>
                <option value="">{profilesRead.isPending ? 'Loading profiles…' : 'Choose a profile'}</option>
                {visibleProfiles.map((candidate) => {
                  const candidateState = profileState(candidate);
                  return (
                    <option key={candidate.id} value={candidate.id} disabled={!candidateState.selectable}>
                      {candidate.displayName} · {candidate.activeRevision?.model ?? 'no revision'} ({candidateState.label})
                    </option>
                  );
                })}
              </NativeSelect>
            </Field>
            {gateway && !gateway.gatewaySynced ? (
              <p role="status" className="text-xs text-warning">The model gateway is not in sync with your profiles. A spawn reconciles it first and fails if the gateway is unreachable.</p>
            ) : null}
            {gatewayRead.isError ? (
              <p role="status" className="text-xs text-muted-foreground">Gateway status unknown. A spawn reconciles the gateway first and fails if it is unreachable.</p>
            ) : null}
            {staleProfile ? <p role="alert" className="text-xs text-destructive">{STALE_PROFILE_TEXT}</p> : null}
            {profilesRead.isError ? <p role="alert" className="text-xs text-destructive">Profiles could not be loaded.</p> : null}
          </div>

          {engines.length > 1 ? (
            <Field label="Engine" error={errors.runtime} description={engineNote ?? 'The agent engine. Only the engines this instance runs are listed.'}>
              <NativeSelect value={draft.runtime} onChange={(event) => chooseEngine(event.target.value as EngineKind)}>
                {engines.map((view) => {
                  const viewState = engineState(view);
                  return <option key={view.runtime} value={view.runtime} disabled={!viewState.selectable}>{viewState.label}</option>;
                })}
              </NativeSelect>
            </Field>
          ) : null}

          {managed ? (
            <Field
              label="Runtime account"
              error={errors.accountConnectionId}
              description={accountsRead.isError
                ? 'Runtime accounts could not be loaded. The run can still use an API key through the Model Gateway.'
                : nativeRun
                  ? 'A subscription sign-in runs in this agent\'s own container and talks to its provider directly. The Model Gateway does not meter it.'
                  : <>Optional. Without one the run uses the profile&apos;s API key through the Model Gateway. Manage accounts in <Link to="/settings/runtime-accounts" className="underline">Runtime accounts</Link>.</>}
            >
              <NativeSelect value={draft.accountConnectionId} onChange={(event) => update({ accountConnectionId: event.target.value })} disabled={accountsRead.isPending}>
                <option value="">{accountsRead.isPending ? 'Loading accounts…' : 'None: API key through the Model Gateway'}</option>
                {accountChoices.map((option) => (
                  <option key={option.account.connectionId} value={option.account.connectionId} disabled={!option.usable}>
                    {option.account.displayLabel} · {option.account.authMode === 'native-subscription' ? 'subscription' : 'API key'}{option.usable ? '' : ` (${option.reason ?? 'unavailable'})`}
                  </option>
                ))}
              </NativeSelect>
            </Field>
          ) : null}

          <Field label="Task" error={errors.prompt} description="The instruction Pi starts with. It is sent to the runner only; the Dashboard does not keep it.">
            <Textarea rows={5} value={draft.prompt} onChange={(event) => update({ prompt: event.target.value })} />
          </Field>

          <fieldset className="grid gap-2" aria-describedby={errors.operations ? operationsErrorId : undefined}>
            <legend className="text-sm font-medium">What the agent may do</legend>
            <NativeSelect aria-label="Permission preset" value={preset} onChange={(event) => choosePreset(event.target.value as PermissionPreset)}>
              {(Object.keys(PRESET_LABELS) as PermissionPreset[]).map((value) => <option key={value} value={value}>{PRESET_LABELS[value]}</option>)}
            </NativeSelect>
            {preset === 'custom' ? (
              <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                {SPAWNABLE_OPERATIONS.map((operation) => {
                  const allowed = ceiling.includes(operation);
                  return (
                    <label key={operation} className="flex items-center gap-2 text-sm">
                      <input
                        type="checkbox"
                        className="size-4 accent-primary"
                        checked={draft.operations.includes(operation)}
                        disabled={!allowed}
                        onChange={(event) => toggleOperation(operation, event.target.checked)}
                      />
                      <span>{OPERATION_LABELS[operation]}{allowed ? '' : ' (not allowed by this profile)'}</span>
                    </label>
                  );
                })}
              </div>
            ) : (
              <p className="text-xs text-muted-foreground">
                {draft.operations.length > 0 ? `Grants: ${SPAWNABLE_OPERATIONS.filter((operation) => draft.operations.includes(operation)).map((operation) => OPERATION_LABELS[operation]).join(', ')}.` : 'Choose a profile to see what this preset grants.'}
                {presetDropped.length > 0 ? ` Not allowed by this profile, so left out: ${presetDropped.map((operation) => OPERATION_LABELS[operation]).join(', ')}.` : ''}
              </p>
            )}
            {errors.operations ? <p id={operationsErrorId} role="alert" className="text-xs text-destructive">{errors.operations}</p> : null}
          </fieldset>

          <fieldset className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <legend className="mb-2 text-sm font-medium">Caps</legend>
            <Field label="Time limit (minutes)" error={errors.ttlMinutes}>
              <Input inputMode="numeric" value={draft.ttlMinutes} onChange={(event) => update({ ttlMinutes: event.target.value })} />
            </Field>
            <Field label="Cost cap (USD)" error={errors.maxCostUsd} description={profile ? `Profile limit ${formatCostMicros(profile.activeRevision?.limits.maxCostMicros)}.` : undefined}>
              <Input inputMode="decimal" value={draft.maxCostUsd} onChange={(event) => update({ maxCostUsd: event.target.value })} />
            </Field>
            <Field label="Input tokens" error={errors.maxInputTokens} description={profile ? `Profile limit ${formatNumber(profile.activeRevision?.limits.maxInputTokens)}.` : undefined}>
              <Input inputMode="numeric" value={draft.maxInputTokens} onChange={(event) => update({ maxInputTokens: event.target.value })} />
            </Field>
            <Field label="Output tokens" error={errors.maxOutputTokens} description={profile ? `Profile limit ${formatNumber(profile.activeRevision?.limits.maxOutputTokens)}.` : undefined}>
              <Input inputMode="numeric" value={draft.maxOutputTokens} onChange={(event) => update({ maxOutputTokens: event.target.value })} />
            </Field>
          </fieldset>
        </form>
      )}

      <DialogFooter>
        {preview ? (
          <>
            <Button type="button" variant="outline" disabled={spawn.isPending} onClick={() => { spawn.reset(); setPreview(null); }}>Back</Button>
            <Button type="button" disabled={spawn.isPending} aria-busy={spawn.isPending || undefined} onClick={() => { void start(); }}>{spawn.isPending ? 'Starting…' : 'Spawn agent'}</Button>
          </>
        ) : (
          <>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
            <Button type="submit" form={formId}>Review</Button>
          </>
        )}
      </DialogFooter>
    </ManagedDialog>
  );
}
