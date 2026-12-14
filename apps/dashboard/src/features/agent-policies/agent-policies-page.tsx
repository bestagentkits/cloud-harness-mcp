import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { ShieldOffIcon } from 'lucide-react';
import { type ReactNode, useRef, useState } from 'react';
import { Section } from '@/components/data/section';
import { StatusBadge } from '@/features/shared/status-badge';
import { EmptyState } from '@/components/feedback/empty-state';
import { ErrorState } from '@/components/feedback/error-state';
import { PageSkeleton } from '@/components/feedback/page-skeleton';
import { ActionButton, Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { typesafeStatusRead } from '@/features/settings/settings-queries';
import { readTypesafeStatus } from '@/features/settings/typesafe-model';
import { ApiError, apiClient, ConflictError } from '@/lib/api-client';
import { mutationErrorText, useBffMutation } from '@/lib/bff-mutation';
import { type BffEnvelope, bffKey, bffQuery } from '@/lib/bff-query';
import { formatDateTime, rec } from '@/lib/format';
import { pageReadQuery } from '@/lib/page-read';
import { PolicyFormEditor } from './policy-editor';
import {
  actionFromSimulation, confirmation, documentFromForm, expectedVersion, formFromDocument, type PolicyDocument, type PolicyForm,
  type PolicyHistory, type PolicyScopeName, type PolicyValidation, type PolicyView, readChanges, readHistory, readOverview,
  readPolicyView, readValidation, savedDocument, type SimulationForm, unconfirmable
} from './policy-model';
import { PolicySimulation } from './policy-simulation';
import { TaskRecipesPanel } from './task-recipes-panel';
import { EffectivePolicyView, InheritanceTable, PolicyChanges, PolicyTable, Row, ValidationResult } from './policy-views';

const OVERVIEW_PATH = '/agent-policies';
const PROJECTS_PATH = '/projects';
const CONCURRENT_SAVE = 'Someone saved this policy while you were editing. The saved version was reloaded; check your draft again before saving.';

/** `baseVersion` is the head the draft was loaded from; a save is fenced on it, not on a later background refetch. */
type Draft = { mode: 'form' | 'json'; form: PolicyForm; jsonText: string; note: string; baseVersion: number };
type Message = { text: string; tone: 'info' | 'error' };
type Confirm = { title: string; description: string; target: string; confirmLabel: string; pendingLabel: string; destructive: boolean; run: () => Promise<unknown> };

const unwrap = <T,>(body: unknown) => (body as BffEnvelope<T> | undefined)?.data;
const isFeatureDisabled = (error: unknown) => error instanceof ApiError && error.status === 503 && error.code === 'feature_disabled';
const status = (error: unknown) => (error instanceof ApiError ? error.status : undefined);

function draftFrom(scope: PolicyScopeName, view: PolicyView): Draft {
  const document = savedDocument(scope, view);
  return { mode: 'form', form: formFromDocument(scope, document), jsonText: JSON.stringify(document, null, 2), note: '', baseVersion: expectedVersion(view) };
}

/** Shown instead of the editor while `AGENT_POLICIES_ENABLED` is off. */
function PoliciesDisabled() {
  return (
    <EmptyState
      icon={ShieldOffIcon}
      title="Agent policies are off on this instance."
      description={<>Set <span className="font-mono">AGENT_POLICIES_ENABLED=true</span> on the runner and restart it to edit, check and simulate execution policies. While it is off the runner refuses every policy operation.</>}
    />
  );
}

/** Whether the TypeSafe key the advisor needs is configured; the key itself is managed on Settings. */
function TypesafeHint() {
  const read = useQuery(typesafeStatusRead());
  const facts = read.data === undefined ? undefined : readTypesafeStatus(unwrap(read.data));
  const state = read.isPending ? 'checking…' : facts ? (facts.configured && facts.enabled ? 'configured' : facts.configured ? 'configured, egress off' : 'not configured') : 'unavailable';
  return (
    <p className="text-xs text-muted-foreground" data-testid="typesafe-hint">
      TypeSafe key: <span className="font-medium text-foreground">{state}</span>. Manage it under <Link to="/settings" hash="settings-typesafe" className="underline hover:text-foreground">Settings → TypeSafe integration</Link>.
    </p>
  );
}

/**
 * Settings > Agent policies (global) and Project > Agent policies (override). The page edits a
 * versioned execution policy as a form or as JSON and previews everything through the runner:
 * "Check changes" returns the effective policy and the weakenings, "Simulate" runs the gate.
 * Every write sends the loaded head version (`expectedVersion`); a write that weakens the
 * effective policy is confirmed against the exact weakening digest the owner reviewed, and a
 * stale head (409) or a changed weakening list (428) never saves silently.
 */
export function AgentPoliciesPage({ scope, projectId }: { scope: PolicyScopeName; projectId?: string }) {
  const queryClient = useQueryClient();
  const base = scope === 'global' ? '/agent-policies/global' : `/agent-policies/projects/${encodeURIComponent(projectId ?? '')}`;
  const historyPath = `${base}/history`;
  const policyRead = useQuery(scope === 'global' ? pageReadQuery('agent-policies', {}) : pageReadQuery('project-agent-policies', { projectId: projectId ?? '' }));
  const historyRead = useQuery({ ...bffQuery<unknown>(historyPath), enabled: policyRead.isSuccess });
  const overviewRead = useQuery({ ...bffQuery<unknown>(OVERVIEW_PATH), enabled: scope === 'global' && policyRead.isSuccess });
  const projectsRead = useQuery({ ...bffQuery<unknown>(PROJECTS_PATH), enabled: policyRead.isSuccess });

  const view = policyRead.data === undefined ? undefined : readPolicyView(unwrap(policyRead.data));
  const [editedDraft, setDraft] = useState<Draft | null>(null);
  const [validation, setValidation] = useState<PolicyValidation | null>(null);
  const [message, setMessage] = useState<Message | null>(null);
  const [older, setOlder] = useState<PolicyHistory | null>(null);
  const [comparison, setComparison] = useState<{ version: number | string; changes: ReturnType<typeof readChanges> } | null>(null);
  const [confirmState, setConfirmState] = useState<Confirm | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const busy = useRef(false);
  // A confirmed write that asks again (a 428) opens the next confirmation before the dialog
  // closes itself; that close must not dismiss the new question.
  const confirmRunning = useRef(false);
  const reasked = useRef(false);

  const refreshAll = () => Promise.all([base, historyPath, OVERVIEW_PATH].map((path) => queryClient.invalidateQueries({ queryKey: bffKey(path).slice(0, 2) })));
  const write = useBffMutation<{ method: 'PUT' | 'POST' | 'DELETE'; path: string; body: Record<string, unknown> }, unknown>({
    mutationFn: ({ method, path, body }) => apiClient.request(path, { method, body }),
    invalidate: [historyPath, OVERVIEW_PATH]
  });

  if (policyRead.isPending) return <PageSkeleton label="Loading agent policies" />;
  if (isFeatureDisabled(policyRead.error)) return <PoliciesDisabled />;
  if (policyRead.isError || !view) return <ErrorState error={policyRead.error} onRetry={() => policyRead.refetch()} />;
  // Until the owner edits, the draft is the saved policy.
  const draft = editedDraft ?? draftFrom(scope, view);

  const say = (text: string, tone: Message['tone'] = 'info') => setMessage(text ? { text, tone } : null);
  const projectNames = new Map((unwrap<{ projects?: Array<{ id: string; name?: string }> }>(projectsRead.data)?.projects ?? []).map((project) => [project.id, project.name ?? project.id]));
  const projectName = projectId ? projectNames.get(projectId) ?? '' : '';

  /**
   * Reloads the saved policy and, unless `keepDraft`, starts the draft over from it. A kept draft
   * is rebased on the reloaded head, so the owner's next save, made after the conflict message,
   * is the one that replaces it.
   */
  async function reload(keepDraft: boolean) {
    const fresh = await policyRead.refetch();
    setOlder(null);
    setComparison(null);
    void refreshAll();
    if (fresh.data === undefined) return;
    const freshView = readPolicyView(unwrap(fresh.data));
    if (keepDraft) setDraft((current) => (current ? { ...current, baseVersion: expectedVersion(freshView) } : current));
    else setDraft(draftFrom(scope, freshView));
  }

  /** The draft as a document, or null with a message when the JSON view does not parse. */
  function draftDocument(current: Draft = draft): PolicyDocument | null {
    if (current.mode === 'form') return documentFromForm(scope, current.form);
    try {
      const parsed = JSON.parse(current.jsonText) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as PolicyDocument;
    } catch { /* reported below */ }
    say('The JSON view does not contain valid JSON.', 'error');
    return null;
  }

  async function check(document: PolicyDocument, intent: 'save' | 'rollback' | 'delete' = 'save'): Promise<PolicyValidation> {
    const result = readValidation(unwrap(await apiClient.request(`${base}/validate`, { method: 'POST', body: { document, intent } })));
    setValidation(result);
    return result;
  }

  /** Runs one page action at a time; a second click while one runs is ignored. */
  async function exclusive(task: () => Promise<void>) {
    if (busy.current) return;
    busy.current = true;
    try { await task(); } finally { busy.current = false; }
  }

  function ask(next: Confirm) {
    if (confirmRunning.current) reasked.current = true;
    setConfirmState(next);
    setConfirmOpen(true);
  }

  async function writeError(error: unknown, retry: () => Promise<void>, what: string) {
    if (error instanceof ConflictError) {
      await reload(true);
      return say(CONCURRENT_SAVE, 'error');
    }
    if (status(error) === 428) {
      say(`The weakenings changed after you reviewed them. Review the ${what} again.`, 'error');
      return retry();
    }
    say(mutationErrorText(error), 'error');
  }

  async function put(document: PolicyDocument, weakeningDigest: string | null) {
    const note = draft.note.trim();
    await write.mutateAsync({ method: 'PUT', path: base, body: { document, expectedVersion: draft.baseVersion, ...confirmation(weakeningDigest), ...(note ? { note } : {}) } });
    setValidation(null);
    await reload(false);
    say('Saved.');
  }

  function promptWeakening(document: PolicyDocument, result: PolicyValidation, description?: string) {
    if (unconfirmable(result)) return say(result.errors[0] ?? 'This change weakens the policy too much to confirm at once.', 'error');
    ask({
      title: 'Save a weaker policy?',
      description: description ?? 'This change lets agents do more than the current effective policy allows. Confirm only if you intend to loosen it.',
      target: result.weakenings.join('; '),
      confirmLabel: 'Save weaker policy',
      pendingLabel: 'Saving…',
      destructive: true,
      run: () => put(document, result.weakeningDigest).catch(async (error: unknown) => {
        await writeError(error, () => recheckWeakening(document), 'save');
      })
    });
  }

  /** After a 428: checks the draft again and asks about the current weakenings, if any remain. */
  async function recheckWeakening(document: PolicyDocument) {
    let fresh: PolicyValidation;
    try { fresh = await check(document); } catch (error) { return say(mutationErrorText(error), 'error'); }
    if (!fresh.valid || !fresh.weakenings.length) return say('The effective policy changed after your check. Review the check result below and save again.', 'error');
    promptWeakening(document, fresh, 'The effective policy changed after your review. This is the current list of weakenings this save would make.');
  }

  async function save() {
    const document = draftDocument();
    if (!document) return;
    let result: PolicyValidation;
    try { result = await check(document); } catch (error) { return say(mutationErrorText(error), 'error'); }
    if (!result.valid) return say('The draft cannot be saved as it is. See the check result below.', 'error');
    if (result.weakenings.length) return promptWeakening(document, result);
    say('Saving…');
    try { await put(document, null); } catch (error) {
      await writeError(error, () => recheckWeakening(document), 'save');
    }
  }

  async function validate() {
    const document = draftDocument();
    if (!document) return;
    try {
      const result = await check(document);
      say(result.valid ? 'Checked. Review the result below.' : 'The draft cannot be saved as it is.', result.valid ? 'info' : 'error');
    } catch (error) { say(mutationErrorText(error), 'error'); }
  }

  async function rollback(revisionId: string, version: number) {
    // Fenced on the head the weakenings below were checked against.
    const fence = expectedVersion(view as PolicyView);
    let result: PolicyValidation;
    try {
      const revision = rec(rec(unwrap(await apiClient.get(`/agent-policies/revisions/${encodeURIComponent(revisionId)}`))).revision);
      result = await check(rec(revision.document), 'rollback');
    } catch (error) { return say(mutationErrorText(error), 'error'); }
    if (unconfirmable(result)) return say(result.errors[0] ?? 'This rollback weakens the policy too much to confirm at once.', 'error');
    const weakens = result.weakenings.length > 0;
    ask({
      title: `Roll back to v${version}?`,
      description: weakens ? 'The rollback creates a new revision and weakens the effective policy.' : 'The rollback creates a new revision with the older document. History is kept.',
      target: weakens ? result.weakenings.join('; ') : `Revision ${revisionId}`,
      confirmLabel: weakens ? 'Roll back and weaken' : 'Roll back',
      pendingLabel: 'Rolling back…',
      destructive: weakens,
      run: async () => {
        try {
          await write.mutateAsync({ method: 'POST', path: `/agent-policies/revisions/${encodeURIComponent(revisionId)}/rollback`, body: { expectedVersion: fence, ...confirmation(result.weakeningDigest) } });
          setValidation(null);
          await reload(false);
          say(`Rolled back to v${version}.`);
        } catch (error) { await writeError(error, () => rollback(revisionId, version), 'rollback'); }
      }
    });
  }

  async function removeProjectPolicy() {
    const fence = expectedVersion(view as PolicyView);
    let result: PolicyValidation = { valid: true, errors: [], widenings: [], weakenings: [], changes: [], effective: null, weakeningDigest: null };
    try {
      // Validating an empty project document previews exactly what removing the policy does.
      if (view?.projectState === 'active') result = await check({ version: 1 }, 'delete');
    } catch (error) { return say(mutationErrorText(error), 'error'); }
    if (unconfirmable(result)) return say(result.errors[0] ?? 'Removing this policy weakens it too much to confirm at once.', 'error');
    ask({
      title: 'Remove the project policy?',
      description: 'The project falls back to the global policy. Revisions stay in the history.',
      target: result.weakenings.length ? result.weakenings.join('; ') : 'No effective permission changes',
      confirmLabel: 'Remove policy',
      pendingLabel: 'Removing…',
      destructive: true,
      run: async () => {
        try {
          await write.mutateAsync({ method: 'DELETE', path: base, body: { expectedVersion: fence, ...confirmation(result.weakeningDigest) } });
          setValidation(null);
          await reload(false);
          say('Project policy removed.');
        } catch (error) { await writeError(error, removeProjectPolicy, 'removal'); }
      }
    });
  }

  async function simulate(form: SimulationForm): Promise<{ decision?: Record<string, unknown>; error?: string }> {
    const body: Record<string, unknown> = { action: actionFromSimulation(form), ...(projectId ? { projectId } : {}) };
    if (form.useDraft) {
      const document = draftDocument();
      if (!document) return { error: 'The JSON view does not contain valid JSON.' };
      body.draft = { scope, document };
    }
    try {
      return { decision: rec(rec(unwrap(await apiClient.request('/agent-policies/simulate', { method: 'POST', body }))).decision) };
    } catch (error) { return { error: mutationErrorText(error) }; }
  }

  async function compare(revisionId: string, version: number) {
    if (!view?.head) return;
    try {
      const data = unwrap(await apiClient.get('/agent-policies/diff', { query: { from: revisionId, to: view.head.revisionId } }));
      setComparison({ version, changes: readChanges(rec(data).changes) });
    } catch (error) { say(mutationErrorText(error), 'error'); }
  }

  const history = historyRead.data === undefined ? null : readHistory(unwrap(historyRead.data));
  // Older pages were read before any later write; a revision the first page now lists is shown once.
  const firstPage = new Set((history?.revisions ?? []).map((revision) => revision.revisionId));
  const revisions = [...(history?.revisions ?? []), ...(older?.revisions ?? []).filter((revision) => !firstPage.has(revision.revisionId))];
  const nextBefore = older ? older.nextBeforeVersion : history?.nextBeforeVersion ?? null;

  async function loadOlder() {
    if (!nextBefore) return;
    try {
      const page = readHistory(unwrap(await apiClient.get(historyPath, { query: { beforeVersion: nextBefore } })));
      setOlder((current) => ({ ...page, revisions: [...(current?.revisions ?? []), ...page.revisions] }));
    } catch (error) { say(mutationErrorText(error), 'error'); }
  }

  function setMode(mode: Draft['mode']) {
    if (mode === draft.mode) return;
    if (mode === 'json') {
      const document = documentFromForm(scope, draft.form);
      setDraft({ ...draft, mode: 'json', jsonText: JSON.stringify(document, null, 2) });
      return;
    }
    const document = draftDocument();
    if (document) setDraft({ ...draft, mode: 'form', form: formFromDocument(scope, document) });
  }

  const head = view.head;
  const orphaned = view.projectState === 'unknown';
  const overview = overviewRead.data === undefined ? null : readOverview(unwrap(overviewRead.data));

  let source: ReactNode;
  if (head) source = <><StatusBadge tone="success">Saved</StatusBadge> v{head.version}{head.createdAt ? <span className="text-muted-foreground"> · {formatDateTime(head.createdAt)}</span> : null}</>;
  else if (scope === 'global') source = <><StatusBadge tone="info">Default</StatusBadge> The read-only default applies until you save a global policy.</>;
  else source = <><StatusBadge tone="info">Inherits</StatusBadge> No project policy: the global policy applies alone.</>;

  return (
    <div className="grid gap-(--stack-gap)" data-testid="agent-policies-page" data-scope={scope}>
      <div className="grid gap-2 rounded-lg border bg-surface p-4">
        <p className="flex flex-wrap items-center gap-2 text-sm" data-testid="policy-source">{source}</p>
        {orphaned ? <p className="flex flex-wrap items-center gap-2 text-sm"><StatusBadge tone="danger">Orphaned</StatusBadge> The project no longer exists; remove this policy.</p> : null}
        <p className="text-sm">
          {scope === 'project'
            ? <>{projectName ? <>Narrows the global policy for <span className="font-medium">{projectName}</span>. </> : null}<Link to="/settings/agent-policies" className="underline hover:text-foreground">Global agent policy</Link> · <Link to="/projects/$projectId" params={{ projectId: projectId ?? '' }} className="underline hover:text-foreground">Back to project</Link></>
            : <Link to="/settings" className="underline hover:text-foreground">Back to Settings</Link>}
        </p>
      </div>

      <Section
        id="policy-editor"
        title={scope === 'global' ? 'Global policy' : 'Project policy'}
        actions={(
          <div role="group" aria-label="Editor view" className="inline-flex gap-1 rounded-md border p-0.5">
            {(['form', 'json'] as const).map((mode) => (
              <Button key={mode} type="button" size="sm" variant={draft.mode === mode ? 'secondary' : 'ghost'} aria-pressed={draft.mode === mode} onClick={() => setMode(mode)}>
                {mode === 'form' ? 'Form' : 'JSON'}
              </Button>
            ))}
          </div>
        )}
      >
        {/* Not a <form>: Radix checkboxes inside one add hidden inputs with inline styles, and nothing here submits. */}
        <div role="group" aria-label={scope === 'global' ? 'Global policy' : 'Project policy'} className="grid gap-5">
          {draft.mode === 'json' ? (
            <Field label="Policy document (JSON)">
              <Textarea rows={18} spellCheck={false} className="font-mono text-xs" value={draft.jsonText} onChange={(event) => setDraft({ ...draft, jsonText: event.target.value })} />
            </Field>
          ) : (
            <PolicyFormEditor scope={scope} form={draft.form} onChange={(form) => setDraft({ ...draft, form })} typesafe={scope === 'global' ? <TypesafeHint /> : null} globalDocument={view.globalDocument} />
          )}
          <Field label="Change note" optional description="Kept in the history.">
            <Input maxLength={500} value={draft.note} onChange={(event) => setDraft({ ...draft, note: event.target.value })} />
          </Field>
          <div className="flex flex-wrap gap-2">
            <ActionButton data-testid="policy-save" pendingLabel="Saving…" onAction={() => exclusive(save)}>Save policy</ActionButton>
            <ActionButton data-testid="policy-check" variant="outline" pendingLabel="Checking…" onAction={() => exclusive(validate)}>Check changes</ActionButton>
            <Button type="button" variant="outline" onClick={() => { setDraft(draftFrom(scope, view)); setValidation(null); say('Draft discarded.'); }}>Discard changes</Button>
            {scope === 'project' && head ? (
              <ActionButton variant="outline" className="text-destructive hover:text-destructive" pendingLabel="Checking…" onAction={() => exclusive(removeProjectPolicy)}>Remove project policy</ActionButton>
            ) : null}
          </div>
          <p role="status" aria-live="polite" data-testid="policy-status" data-tone={message?.tone ?? ''} className={message?.tone === 'error' ? 'min-h-5 text-sm text-destructive' : 'min-h-5 text-sm text-muted-foreground'}>{message?.text ?? ''}</p>
        </div>
      </Section>

      {validation ? <Section id="policy-check-result" title="Check result"><ValidationResult validation={validation} /></Section> : null}

      <Section id="policy-effective" title="Effective policy preview" description="What the runner enforces now, merged from the saved policies.">
        {view.effective
          ? <EffectivePolicyView effective={view.effective} title="Saved effective policy" />
          : <p className="text-sm text-muted-foreground">No effective permissions: this project no longer exists, so every agent action for it is denied.</p>}
      </Section>

      {scope === 'project' && view.globalDocument && view.effective ? (
        <Section id="policy-inheritance" title="Inheritance" description="A project policy can only narrow the global policy. Where the owner marked a class as delegable, the project may choose its effect.">
          <InheritanceTable global={view.globalDocument} project={head?.document ?? null} effective={view.effective} />
        </Section>
      ) : null}

      <PolicySimulation project={scope === 'project'} onSimulate={simulate} />

      <Section id="policy-history" title="History">
        {historyRead.isPending ? <PageSkeleton label="Loading history" /> : historyRead.isError ? <ErrorState error={historyRead.error} onRetry={() => historyRead.refetch()} /> : revisions.length ? (
          <div className="grid gap-3">
            <PolicyTable caption="Revisions" head={['Version', 'Saved', 'Note', 'Origin', '']} testId="policy-history-table">
              {revisions.map((revision) => {
                const current = revision.revisionId === history?.headRevisionId;
                return (
                  <Row key={revision.revisionId} name={<span className="flex items-center gap-2">v{revision.version}{current ? <StatusBadge tone="success">Current</StatusBadge> : null}</span>} cells={[
                    formatDateTime(revision.createdAt),
                    revision.note ?? <span className="text-muted-foreground">—</span>,
                    revision.rollbackOf ? <span className="font-mono text-xs break-all">rollback of {revision.rollbackOf}</span> : <span className="text-muted-foreground">—</span>,
                    current ? null : (
                      <span className="flex flex-wrap justify-end gap-2">
                        <ActionButton size="sm" variant="outline" pendingLabel="Comparing…" onAction={() => compare(revision.revisionId, revision.version)}>Compare with current</ActionButton>
                        <ActionButton size="sm" variant="outline" pendingLabel="Checking…" onAction={() => exclusive(() => rollback(revision.revisionId, revision.version))}>Roll back to v{revision.version}</ActionButton>
                      </span>
                    )
                  ]} />
                );
              })}
            </PolicyTable>
            {nextBefore ? <div><ActionButton size="sm" variant="outline" pendingLabel="Loading…" onAction={loadOlder}>Older revisions</ActionButton></div> : null}
          </div>
        ) : <p className="text-sm text-muted-foreground">No saved revisions yet.</p>}
        {comparison ? <PolicyChanges changes={comparison.changes} title={`Changes from v${comparison.version} to the current policy`} /> : null}
      </Section>

      {scope === 'global' ? (
        <Section id="policy-projects" title="Project policies">
          {overview === null ? (overviewRead.isError ? <ErrorState error={overviewRead.error} onRetry={() => overviewRead.refetch()} /> : <PageSkeleton label="Loading project policies" />) : overview.projects.length ? (
            <div className="grid gap-2">
              {overview.projectsTruncated ? <p className="text-sm text-muted-foreground">Showing the {overview.projects.length} most recently changed project policies. Open a project to see a policy that is not listed.</p> : null}
              <ul className="grid gap-2" data-testid="policy-projects">
                {overview.projects.map((entry) => (
                  <li key={entry.projectId} className="flex flex-wrap items-center gap-2 text-sm">
                    <Link to="/projects/$projectId/agent-policies" params={{ projectId: entry.projectId }} className="font-medium underline-offset-4 hover:underline">{projectNames.get(entry.projectId) ?? entry.projectId}</Link>
                    {entry.version !== null ? <span className="rounded border px-1 text-xs">v{entry.version}</span> : null}
                    {entry.orphaned ? <StatusBadge tone="danger">Orphaned</StatusBadge> : null}
                  </li>
                ))}
              </ul>
            </div>
          ) : <p className="text-sm text-muted-foreground">No project narrows the global policy. Open a project to add one.</p>}
        </Section>
      ) : null}

      {scope === 'global' ? <TaskRecipesPanel /> : null}

      {confirmState ? (
        <ConfirmDialog
          open={confirmOpen}
          onOpenChange={(open) => {
            if (!open && reasked.current) { reasked.current = false; return; }
            setConfirmOpen(open);
          }}
          title={confirmState.title}
          description={confirmState.description}
          target={confirmState.target}
          confirmLabel={confirmState.confirmLabel}
          pendingLabel={confirmState.pendingLabel}
          destructive={confirmState.destructive}
          onConfirm={async () => {
            confirmRunning.current = true;
            reasked.current = false;
            try { await confirmState.run(); } finally { confirmRunning.current = false; }
          }}
        />
      ) : null}
    </div>
  );
}
