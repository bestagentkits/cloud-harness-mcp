import { useQuery } from '@tanstack/react-query';
import { ArchiveIcon } from 'lucide-react';
import { useCallback, useState } from 'react';
import { CursorPager } from '@/components/data/cursor-pager';
import { Section } from '@/components/data/section';
import { AsyncStatus } from '@/components/feedback/async-status';
import { EmptyState } from '@/components/feedback/empty-state';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { DataTable, type DataTableColumn } from '@/components/ui/data-table';
import { apiClient } from '@/lib/api-client';
import { bffPath } from '@/lib/bff-query';
import { useBffMutation } from '@/lib/bff-mutation';
import { formatBytes, formatDateTime } from '@/lib/format';
import { usePagePrimaryAction } from '@/lib/page-primary-action';
import { type Artifact, artifactDeletable, artifactDownloadHref, artifactRestorable, artifactsPage, restoreBody, type RestoreValues, snapshotBody, type SnapshotValues } from './artifacts-model';
import { artifactsPageQuery, restoreTargetsFailed, restoreTargetsQuery } from './artifacts-query';
import { RestoreDialog } from './restore-dialog';
import { SnapshotDialog } from './snapshot-dialog';

export type ArtifactsSearch = { cursor?: string | undefined };

const linkButton = 'inline-flex h-8 items-center rounded-md border px-3 text-sm font-medium hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none';

/**
 * Retained artifact snapshots (`GET /artifacts?limit=50`), paged forward by the opaque
 * cursor in the URL. "Create snapshot" is the page's primary action (generation 0, a new
 * record); a delete confirms and is fenced by the record's generation, so a snapshot that
 * changed since the page loaded is refused with a 409 and the list refetches. "Restore"
 * copies a snapshot into an active workspace (every page of the owner's `/workspaces` list,
 * read only while the dialog is open); an existing file is replaced only after an explicit
 * confirmation, and a success refetches the target workspace's file and Git views (and the
 * artifact list, which a refused restore refetches too).
 */
export function ArtifactsPage({ search, onCursor }: { search: ArtifactsSearch; onCursor: (cursor: string | undefined) => void }) {
  const read = useQuery(artifactsPageQuery(search.cursor));
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState<Artifact & { generation: number }>();
  const [restoring, setRestoring] = useState<Artifact>();
  const targets = useQuery({ ...restoreTargetsQuery(), enabled: restoring !== undefined });
  usePagePrimaryAction('artifacts', { onSelect: useCallback(() => setCreating(true), []) });

  const create = useBffMutation<SnapshotValues, unknown>({
    mutationFn: (values) => apiClient.request('/artifacts', { method: 'POST', body: snapshotBody(values) }),
    invalidate: ['/artifacts'],
    successToast: 'Retained artifact snapshot created.',
    errorTitle: 'The snapshot was not created'
  });
  const remove = useBffMutation<Artifact & { generation: number }, unknown>({
    mutationFn: (artifact) => apiClient.request(bffPath('artifacts', artifact.artifactId), { method: 'DELETE', body: { expectedGeneration: artifact.generation } }),
    invalidate: ['/artifacts'],
    successToast: 'Artifact deleted.',
    errorTitle: 'The artifact was not deleted'
  });

  const restore = useBffMutation<{ artifact: Artifact; values: RestoreValues }, unknown>({
    mutationFn: ({ artifact, values }) => apiClient.request(bffPath('artifacts', artifact.artifactId, 'restore'), { method: 'POST', body: restoreBody(artifact, values) }),
    // A success changes the target workspace's files and Git state, not the artifact. These
    // targets also refetch on a 409, so a hash mismatch or store conflict reloads the list the
    // dialog then points at.
    invalidate: ({ values }) => {
      const base = bffPath('workspaces', values.workspaceId);
      return ['/artifacts', `${base}/files`, `${base}/files/content`, `${base}/git/status`, `${base}/git/diff`];
    },
    successToast: 'Artifact restored to the workspace.'
  });

  const columns: DataTableColumn<Artifact>[] = [
    {
      id: 'name', header: 'Name', cell: (artifact) => (
        <div className="grid min-w-0">
          <span className="truncate font-medium">{artifact.logicalName}</span>
          <span className="truncate font-mono text-xs text-muted-foreground">{artifact.artifactId}</span>
          {artifactRestorable(artifact) ? null : <span className="text-xs text-muted-foreground">Restore unavailable: no valid SHA-256 to pin.</span>}
        </div>
      ),
      // With the SHA-256 column shown (lg and up), three row actions would squeeze the name.
      className: 'lg:min-w-40'
    },
    { id: 'size', header: 'Size', cell: (artifact) => formatBytes(artifact.sizeBytes), className: 'whitespace-nowrap tabular-nums' },
    { id: 'sha', header: 'SHA-256', cell: (artifact) => <span className="font-mono text-xs break-all">{artifact.sha256}</span>, className: 'hidden lg:table-cell' },
    { id: 'expires', header: 'Expires', cell: (artifact) => formatDateTime(artifact.expiresAt), className: 'whitespace-nowrap' },
    {
      id: 'actions', header: <span className="sr-only">Actions</span>, cell: (artifact) => (
        <div className="flex justify-end gap-2">
          <a className={linkButton} href={artifactDownloadHref(artifact.artifactId)} download={artifact.logicalName}>Download<span className="sr-only"> {artifact.logicalName}</span></a>
          <Button size="sm" variant="outline" disabled={!artifactRestorable(artifact)} onClick={() => { if (artifactRestorable(artifact)) setRestoring(artifact); }}>
            Restore<span className="sr-only"> {artifact.logicalName}</span>
          </Button>
          <Button size="sm" variant="destructive" disabled={!artifactDeletable(artifact)} onClick={() => { if (artifactDeletable(artifact)) setDeleting(artifact); }}>
            Delete<span className="sr-only"> {artifact.logicalName}</span>
          </Button>
        </div>
      )
    }
  ];

  return (
    <div className="grid gap-(--stack-gap)">
      <p className="rounded-lg border bg-surface p-3 text-sm text-muted-foreground">
        <strong className="font-medium text-foreground">Retained artifact snapshots.</strong>{' '}
        These bounded copies persist until their displayed expiry or deletion. Tasks and sessions are volatile runtime state.
      </p>
      <AsyncStatus query={read} label="artifacts">
        {(body) => {
          const { artifacts, nextCursor } = artifactsPage(body);
          return (
            <Section title="Retained artifacts">
              <DataTable
                caption={`${artifacts.length} snapshots`}
                columns={columns}
                rows={artifacts}
                rowKey={(artifact) => artifact.artifactId}
                empty={<EmptyState icon={ArchiveIcon} title="No retained snapshots yet" description="Create one to keep a bounded copy of a workspace file." action={<Button size="sm" onClick={() => setCreating(true)}>Create snapshot</Button>} />}
              />
              <CursorPager cursor={search.cursor} nextCursor={nextCursor} onCursor={onCursor} label="Artifacts" />
            </Section>
          );
        }}
      </AsyncStatus>
      <SnapshotDialog open={creating} onOpenChange={setCreating} onSubmit={(values) => create.mutateAsync(values)} />
      <RestoreDialog
        artifact={restoring}
        workspaces={targets.data?.workspaces}
        workspacesIncomplete={targets.data?.incomplete ?? false}
        workspacesError={restoreTargetsFailed(targets)}
        onOpenChange={(open) => { if (!open) setRestoring(undefined); }}
        onSubmit={(artifact, values) => restore.mutateAsync({ artifact, values })}
      />
      <ConfirmDialog
        open={deleting !== undefined}
        onOpenChange={(open) => { if (!open) setDeleting(undefined); }}
        title="Delete retained artifact?"
        description="Delete this bounded snapshot before its retention expiry?"
        {...(deleting ? { target: deleting.artifactId } : {})}
        confirmLabel="Delete artifact"
        pendingLabel="Deleting…"
        destructive
        onConfirm={() => (deleting ? remove.mutateAsync(deleting) : Promise.resolve())}
      />
    </div>
  );
}
