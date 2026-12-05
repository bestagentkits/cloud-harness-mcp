/**
 * Retained artifact snapshots (`artifact_list` in `apps/api/src/dashboard-response.ts`): one
 * page of `ARTIFACTS_PAGE_SIZE` with an opaque `cursor`, and the snapshot request the
 * classic page sends (`loadArtifacts` in `apps/api/dashboard/dashboard.js`).
 */
import { z } from 'zod';
import { arr, text } from '@/lib/format';

export type Artifact = {
  artifactId: string;
  logicalName: string;
  sha256: string;
  sizeBytes?: number;
  workspaceId?: string;
  expiresAt?: string;
  generation?: number;
};

export const ARTIFACTS_PAGE_SIZE = 50;

export function artifactsOf(data: unknown): Artifact[] {
  return arr((data as Record<string, unknown> | undefined)?.artifacts)
    .filter((artifact) => text(artifact.artifactId) !== '')
    .map((artifact) => {
      const workspaceId = text(artifact.workspaceId); const expiresAt = text(artifact.expiresAt);
      return {
        artifactId: text(artifact.artifactId),
        logicalName: text(artifact.logicalName) || text(artifact.artifactId),
        sha256: text(artifact.sha256),
        ...(typeof artifact.sizeBytes === 'number' ? { sizeBytes: artifact.sizeBytes } : {}),
        ...(workspaceId ? { workspaceId } : {}),
        ...(expiresAt ? { expiresAt } : {}),
        ...(typeof artifact.generation === 'number' ? { generation: artifact.generation } : {})
      };
    });
}

export function artifactsPage(body: unknown): { artifacts: Artifact[]; nextCursor: string | undefined } {
  const envelope = body && typeof body === 'object' ? (body as { data?: unknown; cursor?: unknown }) : {};
  return { artifacts: artifactsOf(envelope.data), nextCursor: typeof envelope.cursor === 'string' && envelope.cursor ? envelope.cursor : undefined };
}

/** The same-origin BFF download; the browser saves it under the snapshot's logical name. */
export function artifactDownloadHref(artifactId: string): string {
  return `/dashboard/api/v1/artifacts/${encodeURIComponent(artifactId)}/download`;
}

/** A delete is fenced by the record's generation; a record without one cannot be deleted from here. */
export function artifactDeletable(artifact: Artifact): artifact is Artifact & { generation: number } {
  return Number.isInteger(artifact.generation) && (artifact.generation ?? 0) > 0;
}

/** The snapshot form, with the `artifacts_snapshot` contract's bounds. */
export const snapshotSchema = z.object({
  workspaceId: z.string().trim().regex(/^ws_[A-Za-z0-9_-]{20,80}$/, 'Give a workspace ID, for example ws_ followed by its identifier.'),
  path: z.string().trim().min(1, 'Give the file path inside the workspace.').max(1_024, 'Use at most 1024 characters.'),
  logicalName: z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/, 'Start with a letter or digit; use letters, digits, dot, dash or underscore, at most 128 characters.'),
  retentionSeconds: z.string().trim().refine((value) => value === '' || (/^\d+$/.test(value) && Number(value) >= 60 && Number(value) <= 2_592_000), 'Use 60 to 2592000 seconds, or leave it empty for the server default.')
});
export type SnapshotValues = z.infer<typeof snapshotSchema>;

/** The create body: generation 0 (a new record), and retention only when one was given. */
export function snapshotBody(values: SnapshotValues): Record<string, unknown> {
  return {
    workspaceId: values.workspaceId.trim(),
    path: values.path.trim(),
    logicalName: values.logicalName.trim(),
    ...(values.retentionSeconds.trim() ? { retentionSeconds: Number(values.retentionSeconds.trim()) } : {}),
    expectedGeneration: 0
  };
}

/**
 * The restore target: a path relative to the workspace root, within the `artifact_restore`
 * contract's bound. The worker refuses a path that escapes the workspace; this check only
 * catches the obvious cases before anything is sent.
 */
export function restorePathError(path: string): string | undefined {
  const value = path.trim();
  if (!value) return 'Give the destination path inside the workspace.';
  if (value.length > 1_024) return 'Use at most 1024 characters.';
  if (value.startsWith('/') || value.startsWith('\\') || /^[A-Za-z]:/.test(value)) return 'Use a path relative to the workspace root.';
  if (value.split(/[/\\]/).some((segment) => segment === '..')) return 'The path cannot leave the workspace.';
  if (/[/\\]$/.test(value)) return 'Name a file, not a directory.';
  return undefined;
}

export type RestoreValues = { workspaceId: string; path: string; overwrite: boolean };

/** A restore pins the listed SHA-256, so a record without a valid digest cannot be restored from here. */
export function artifactRestorable(artifact: Artifact): boolean {
  return /^[0-9a-f]{64}$/.test(artifact.sha256);
}

/**
 * The restore body. `overwrite` is true only after the operator's explicit confirmation, so
 * an existing destination file is refused with a 409 by default; the artifact's SHA-256 pins
 * the bytes the page listed, so a snapshot that no longer matches is refused too. The page
 * offers a restore only when `artifactRestorable` holds, so the pin is always present.
 */
export function restoreBody(artifact: Artifact, values: RestoreValues): Record<string, unknown> {
  return { workspaceId: values.workspaceId, path: values.path.trim(), overwrite: values.overwrite, expectedSha256: artifact.sha256 };
}

/** The worker's refusal for an existing destination file: the one 409 that replacing resolves. */
export function isDestinationExists(message: string): boolean {
  return /destination file already exists/i.test(message);
}
