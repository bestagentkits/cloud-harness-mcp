import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { DetailList } from '@/components/data/detail-list';
import { Button } from '@/components/ui/button';
import { DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { ManagedDialog } from '@/components/ui/managed-dialog';
import { toast } from '@/components/ui/toast-store';
import { apiClient, ConflictError } from '@/lib/api-client';
import { bffPath } from '@/lib/bff-query';
import { bffPrefix, mutationErrorText } from '@/lib/bff-mutation';
import { refreshApprovalReads } from '@/features/approvals/approvals-model';
import { type ListedRepository, type RunResult, runResultOfEnvelope, SCRIPT_PATTERN, skillRunFailure, type WorkspaceSkill } from '../automation-model';
import { pendingSkillGrant, type PendingSkillGrant, SkillGrantSpentError, SkillGrantStageError, skillApprovalRequest, type SkillRunBody, skillRunBody } from '../skill-run-grant';

/** What the operator is asked to approve: the run the runner bound its grant to. */
type Approval = { grant: PendingSkillGrant; name: string; body: SkillRunBody };

const MAX_TIMER_MS = 2_147_483_647;

export const STALE_SKILL_MESSAGE = 'The skill changed since this page loaded, so the script did not run. The list now shows its current revision: review it and run the script again.';
export const EXPIRED_APPROVAL_MESSAGE = 'The approval expired before it was approved, so the script did not run. Run it again to request a new approval.';

/**
 * Runs one named script of a skill. The runner holds every skill run for an owner privilege
 * grant: the first request returns the grant it minted for exactly this request, the dialog
 * shows that request, and on approval sends the same body once more with the grant
 * (`skill-run-grant.ts`). Rejecting, cancelling, closing the dialog or leaving the page drops
 * the grant. A script that ran and exited non-zero is not a dialog error: its exit code and
 * output are shown like a finished run's.
 */
export function SkillRunDialog({ workspaceId, skill, repository, skillsPath, onOpenChange, onResult }: {
  workspaceId: string;
  skill: WorkspaceSkill | undefined;
  repository: ListedRepository | undefined;
  skillsPath: string;
  onOpenChange: (open: boolean) => void;
  onResult: (title: string, result: RunResult, failed: boolean) => void;
}) {
  const formId = useId();
  const queryClient = useQueryClient();
  const [script, setScript] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [approval, setApproval] = useState<Approval>();
  const current = useRef<Approval | undefined>(undefined);
  useEffect(() => { current.current = approval; }, [approval]);
  const open = skill !== undefined;

  // Leaving the page (navigation, another tab, sign-out) drops a grant still waiting.
  useEffect(() => () => current.current?.grant.discard(), []);

  const dropApproval = () => { current.current?.grant.discard(); setApproval(undefined); };
  const changeOpen = (next: boolean) => {
    if (!next) { dropApproval(); setScript(''); setError(''); }
    onOpenChange(next);
  };

  // The runner stops honouring a grant at its expiry, so the dialog stops offering it then.
  useEffect(() => {
    if (!approval?.grant.expiresAt || busy) return undefined;
    const expire = () => { approval.grant.discard(); setApproval(undefined); setError(EXPIRED_APPROVAL_MESSAGE); };
    const left = Date.parse(approval.grant.expiresAt) - Date.now();
    if (left <= 0) { expire(); return undefined; }
    // Beyond the timer range the click-time check alone applies (runner grants live a minute).
    if (left > MAX_TIMER_MS) return undefined;
    const timer = setTimeout(expire, left);
    return () => clearTimeout(timer);
  }, [approval, busy]);

  const finished = (title: string, data: unknown) => {
    onResult(title, runResultOfEnvelope(data), false);
    toast({ title: 'Skill script finished.', variant: 'success' });
    void queryClient.invalidateQueries({ queryKey: bffPrefix(skillsPath) });
    changeOpen(false);
  };

  /** Reports a failure where the operator is looking: a run that ran shows its result, anything else stays in the dialog. */
  const failed = (title: string, failure: unknown) => {
    const ran = skillRunFailure(failure);
    if (ran) {
      onResult(title, ran, true);
      toast({ title: 'Skill script exited with an error.', variant: 'destructive' });
      changeOpen(false);
      return;
    }
    if (failure instanceof ConflictError) {
      void queryClient.invalidateQueries({ queryKey: bffPrefix(skillsPath) });
      setError(STALE_SKILL_MESSAGE);
      return;
    }
    setError(failure instanceof SkillGrantSpentError ? failure.message : mutationErrorText(failure));
  };

  async function submit() {
    if (!skill?.contentSha256 || busy) return;
    const chosen = script.trim();
    if (!SCRIPT_PATTERN.test(chosen)) { setError('Use the script name only: letters, digits, dot, dash or underscore, at most 120 characters.'); return; }
    setError('');
    const body = skillRunBody({ ...skill, contentSha256: skill.contentSha256 }, chosen, repository);
    const { name } = skill;
    const send = (sent: SkillRunBody & { approvalGrantToken?: string }) =>
      apiClient.request(`${bffPath('workspaces', workspaceId, 'skills', name)}/run`, { method: 'POST', body: sent });
    setBusy(true);
    try {
      finished(`${name} · ${chosen}`, await send(body));
    } catch (failure) {
      const grant = skillApprovalRequest(failure);
      if (grant) {
        setApproval({ grant: pendingSkillGrant(grant, body, send), name, body });
        void refreshApprovalReads(queryClient);
      } else {
        failed(`${name} · ${chosen}`, failure);
      }
    } finally {
      setBusy(false);
    }
  }

  async function decide(decision: 'approve' | 'reject') {
    const held = approval;
    if (!held || busy) return;
    if (held.grant.expired()) { dropApproval(); setError(EXPIRED_APPROVAL_MESSAGE); return; }
    const title = `${held.name} · ${held.body.script}`;
    setBusy(true);
    try {
      if (decision === 'reject') {
        await held.grant.reject();
        toast({ title: 'Approval rejected. The script did not run.' });
        changeOpen(false);
      } else {
        finished(title, await held.grant.approveAndRun());
      }
    } catch (failure) {
      setApproval(undefined);
      if (failure instanceof SkillGrantStageError) {
        if (failure.stage === 'approve') setError(`The script did not run: ${mutationErrorText(failure.cause)}`);
        else failed(title, failure.cause);
      } else {
        failed(title, failure);
      }
    } finally {
      setBusy(false);
      void refreshApprovalReads(queryClient);
    }
  }

  return (
    <ManagedDialog open={open} onOpenChange={changeOpen} guard={{ dirty: script !== '' && !busy && !approval, locked: busy }}>
      {approval ? (
        <ApprovalView approval={approval} repository={repository} busy={busy} onDecide={(decision) => void decide(decision)} onCancel={() => changeOpen(false)} />
      ) : (
        <>
          <DialogHeader>
            <DialogTitle>Run a skill script</DialogTitle>
            <DialogDescription>
              The script runs inside the workspace executor for <span className="font-mono">{skill?.name}</span>, against the content digest shown on this page. The runner asks for your approval before it runs.
            </DialogDescription>
          </DialogHeader>
          <form id={formId} className="grid gap-4" noValidate onSubmit={(event) => { event.preventDefault(); void submit(); }}>
            <Field label="Script" description="The script's name inside the skill, for example check.sh." error={error || undefined}>
              <Input autoFocus autoComplete="off" maxLength={120} className="font-mono" value={script} onChange={(event) => setScript(event.target.value)} />
            </Field>
          </form>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={() => changeOpen(false)}>Cancel</Button>
            <Button type="submit" form={formId} disabled={busy} aria-busy={busy || undefined}>{busy ? 'Requesting approval…' : 'Run script'}</Button>
          </DialogFooter>
        </>
      )}
    </ManagedDialog>
  );
}

/** The request the runner holds, shown in full, with the two decisions it accepts. */
function ApprovalView({ approval, repository, busy, onDecide, onCancel }: {
  approval: Approval;
  repository: ListedRepository | undefined;
  busy: boolean;
  onDecide: (decision: 'approve' | 'reject') => void;
  onCancel: () => void;
}) {
  const { body, grant, name } = approval;
  const expires = grant.expiresAt ? new Date(grant.expiresAt).toLocaleTimeString() : undefined;
  return (
    <>
      <DialogHeader>
        <DialogTitle>Approve and run this skill script?</DialogTitle>
        <DialogDescription>
          The runner holds this run for your approval. Approving runs exactly this request once, in a disposable helper container from the verified skill revision; any other request needs a new approval.
        </DialogDescription>
      </DialogHeader>
      <DetailList className="sm:grid-cols-1 lg:grid-cols-1" items={[
        { label: 'Skill', value: name, mono: true },
        { label: 'Script', value: body.script, mono: true },
        { label: 'Content digest', value: body.expectedContentSha256, mono: true },
        ...(body.source ? [{ label: 'Source', value: body.source }] : []),
        ...(repository && body.repositoryId ? [{ label: 'Repository', value: repository.repositoryAlias ?? body.repositoryId, mono: true }] : []),
        { label: 'Approval expires', value: expires ?? 'Not reported' }
      ]} />
      <p className="text-xs text-muted-foreground">Cancelling or leaving this page rejects the approval, and the script does not run.</p>
      <DialogFooter>
        <Button type="button" variant="outline" disabled={busy} onClick={onCancel}>Cancel</Button>
        <Button type="button" variant="outline" disabled={busy} onClick={() => onDecide('reject')}>Reject</Button>
        <Button type="button" disabled={busy} aria-busy={busy || undefined} onClick={() => onDecide('approve')}>{busy ? 'Running…' : 'Approve and run'}</Button>
      </DialogFooter>
    </>
  );
}
