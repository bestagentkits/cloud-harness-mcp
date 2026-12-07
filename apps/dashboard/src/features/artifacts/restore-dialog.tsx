import { useId, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { ManagedDialog } from '@/components/ui/managed-dialog';
import { NativeSelect } from '@/components/ui/select';
import { repositoryName, type Workspace } from '@/features/workspaces/workspace-model';
import { ConflictError } from '@/lib/api-client';
import { mutationErrorText } from '@/lib/bff-mutation';
import { formatBytes } from '@/lib/format';
import { type Artifact, isDestinationExists, restorePathError, type RestoreValues } from './artifacts-model';

const EXISTS_HELP = 'Choose another path, or confirm replacing the existing file and restore again.';
const STALE_HELP = 'The listed snapshot may be out of date. Close this dialog, reload the artifacts list, and try again. If the refusal persists, this snapshot cannot be restored.';

/**
 * "Restore to workspace": copies one retained snapshot into an active workspace. The target
 * starts at the workspace the snapshot came from (when it is still active) and at the
 * snapshot's logical name, relative to the workspace root.
 *
 * An existing file is never replaced by default: the server answers 409 and the dialog stays
 * open with a conflict notice. Replacing takes an explicit confirmation, which turns the
 * submit into a destructive "Restore and replace"; changing the workspace or the path clears
 * it, so each destination is confirmed on its own. The request carries the listed SHA-256, so
 * a snapshot whose bytes no longer match is refused too, and the notice then asks for a
 * reload of the list instead of offering to replace. Restoring identical bytes
 * to the same path is safe to repeat, so no idempotency key is sent (the route takes none).
 */
export function RestoreDialog({ artifact, workspaces, workspacesIncomplete, workspacesError, onOpenChange, onSubmit }: {
  artifact: Artifact | undefined;
  /** The active workspaces the owner can restore into; `undefined` while the list loads. */
  workspaces: readonly Workspace[] | undefined;
  /** The list stopped at its page bound, so some workspaces may be missing. */
  workspacesIncomplete?: boolean;
  workspacesError?: boolean;
  onOpenChange: (open: boolean) => void;
  onSubmit: (artifact: Artifact, values: RestoreValues) => Promise<unknown>;
}) {
  // Keyed per artifact and unmounted on close, so every open starts from the defaults.
  return artifact ? (
    <RestoreForm key={artifact.artifactId} artifact={artifact} workspaces={workspaces} workspacesIncomplete={workspacesIncomplete ?? false} workspacesError={workspacesError ?? false} onOpenChange={onOpenChange} onSubmit={onSubmit} />
  ) : null;
}

function RestoreForm({ artifact, workspaces, workspacesIncomplete, workspacesError, onOpenChange, onSubmit }: {
  artifact: Artifact;
  workspaces: readonly Workspace[] | undefined;
  workspacesIncomplete: boolean;
  workspacesError: boolean;
  onOpenChange: (open: boolean) => void;
  onSubmit: (artifact: Artifact, values: RestoreValues) => Promise<unknown>;
}) {
  const formId = useId();
  const overwriteId = useId();
  const defaultPath = artifact.logicalName;
  const sourceListed = (list: readonly Workspace[]) => Boolean(artifact.workspaceId && list.some((workspace) => workspace.workspaceId === artifact.workspaceId));
  // The starting target; the discard guard compares the current choice against it.
  const [initialWorkspaceId, setInitialWorkspaceId] = useState(() => (workspaces && sourceListed(workspaces) ? artifact.workspaceId ?? '' : ''));
  const [workspaceId, setWorkspaceId] = useState(initialWorkspaceId);
  const [path, setPath] = useState(defaultPath);
  const [overwrite, setOverwrite] = useState(false);
  const [errors, setErrors] = useState<{ workspaceId?: string | undefined; path?: string | undefined }>({});
  const [conflict, setConflict] = useState<{ message: string; exists: boolean }>();
  const [failure, setFailure] = useState('');
  const [pending, setPending] = useState(false);
  const loading = workspaces === undefined && !workspacesError;
  const none = workspaces !== undefined && workspaces.length === 0;
  // The list may arrive after the dialog opened: adopt the source workspace once it does.
  const [adopted, setAdopted] = useState(workspaces !== undefined);
  if (!adopted && workspaces !== undefined) {
    setAdopted(true);
    if (!workspaceId && sourceListed(workspaces)) {
      setWorkspaceId(artifact.workspaceId ?? '');
      setInitialWorkspaceId(artifact.workspaceId ?? '');
    }
  }

  function edited() { setConflict(undefined); setFailure(''); }
  // A new destination needs its own confirmation before anything there is replaced.
  function destinationChanged() { setOverwrite(false); edited(); }

  async function submit() {
    const next = {
      workspaceId: workspaceId && workspaces?.some((workspace) => workspace.workspaceId === workspaceId) ? undefined : 'Choose an active workspace to restore into.',
      path: restorePathError(path)
    };
    setErrors(next);
    if (next.workspaceId || next.path) return;
    setConflict(undefined); setFailure(''); setPending(true);
    try {
      await onSubmit(artifact, { workspaceId, path: path.trim(), overwrite });
      onOpenChange(false);
    } catch (error) {
      if (error instanceof ConflictError) setConflict({ message: error.message || 'the destination conflicts with this restore.', exists: isDestinationExists(error.message) });
      else setFailure(mutationErrorText(error));
    } finally {
      setPending(false);
    }
  }

  const dirty = workspaceId !== initialWorkspaceId || path !== defaultPath || overwrite;
  return (
    <ManagedDialog open onOpenChange={onOpenChange} guard={{ dirty: dirty && !pending, locked: pending }}>
      <DialogHeader>
        <DialogTitle>Restore to workspace</DialogTitle>
        <DialogDescription>
          Copies <span className="font-medium text-foreground">{artifact.logicalName}</span>
          {artifact.sizeBytes !== undefined ? ` (${formatBytes(artifact.sizeBytes)})` : ''} into an active workspace. The retained snapshot stays as it is.
        </DialogDescription>
      </DialogHeader>
      <form id={formId} className="grid gap-4" noValidate onSubmit={(event) => { event.preventDefault(); void submit(); }}>
        <Field
          label="Target workspace"
          description={loading ? 'Loading active workspaces…' : workspacesError ? 'The workspace list could not be loaded. Close the dialog and try again.' : none ? 'No active workspace to restore into. Open or resume one first.' : workspacesIncomplete ? 'Only active workspaces accept a restore. The list is incomplete: some workspaces could not be listed.' : 'Only active workspaces accept a restore.'}
          error={errors.workspaceId}
        >
          <NativeSelect value={workspaceId} disabled={loading || none || workspacesError} onChange={(event) => { setWorkspaceId(event.target.value); destinationChanged(); }}>
            <option value="" disabled>Choose a workspace</option>
            {(workspaces ?? []).map((workspace) => (
              <option key={workspace.workspaceId} value={workspace.workspaceId}>
                {`${repositoryName(workspace.repositoryUrl)} (${workspace.workspaceId})${workspace.workspaceId === artifact.workspaceId ? ' (source)' : ''}`}
              </option>
            ))}
          </NativeSelect>
        </Field>
        <Field label="Destination path" description="Relative to the workspace root. Missing folders are created." error={errors.path}>
          <Input autoFocus autoComplete="off" maxLength={1_024} className="font-mono" value={path} onChange={(event) => { setPath(event.target.value); destinationChanged(); }} />
        </Field>
        <div className="grid gap-1.5">
          <div className="flex items-center gap-2">
            <Checkbox id={overwriteId} checked={overwrite} onCheckedChange={(checked) => { setOverwrite(checked === true); edited(); }} />
            <Label htmlFor={overwriteId} className="font-normal">Replace an existing file at this path</Label>
          </div>
          {overwrite ? <p className="text-xs text-destructive">The file at this path will be overwritten with the snapshot. This cannot be undone.</p> : null}
        </div>
        {conflict ? (
          <div role="alert" className="grid gap-1 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm" data-testid="restore-conflict">
            <p className="font-medium">The restore was refused: {conflict.message}</p>
            <p>{conflict.exists ? EXISTS_HELP : STALE_HELP}</p>
          </div>
        ) : null}
        {failure ? <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm">{failure}</p> : null}
      </form>
      <DialogFooter>
        <Button type="button" variant="outline" disabled={pending} onClick={() => onOpenChange(false)}>Cancel</Button>
        <Button type="submit" form={formId} variant={overwrite ? 'destructive' : 'default'} disabled={pending || loading || none || workspacesError} aria-busy={pending || undefined}>
          {pending ? 'Restoring…' : overwrite ? 'Restore and replace file' : 'Restore to workspace'}
        </Button>
      </DialogFooter>
    </ManagedDialog>
  );
}
