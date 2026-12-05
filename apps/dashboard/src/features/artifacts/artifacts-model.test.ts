import { describe, expect, it } from 'vitest';
import { artifactDeletable, artifactDownloadHref, artifactRestorable, artifactsPage, isDestinationExists, restoreBody, restorePathError, snapshotBody, snapshotSchema } from './artifacts-model';

describe('artifacts model', () => {
  it('reads a page with its cursor and drops records without an id', () => {
    const page = artifactsPage({ data: { artifacts: [{ artifactId: 'art_1', sha256: 'x', generation: 2 }, { logicalName: 'orphan' }] }, cursor: 'c_2' });
    expect(page).toEqual({ artifacts: [{ artifactId: 'art_1', logicalName: 'art_1', sha256: 'x', generation: 2 }], nextCursor: 'c_2' });
    expect(artifactsPage({ data: {} }).nextCursor).toBeUndefined();
  });

  it('downloads through the encoded same-origin BFF path', () => {
    expect(artifactDownloadHref('art/1')).toBe('/dashboard/api/v1/artifacts/art%2F1/download');
  });

  it('deletes only a record with a positive generation', () => {
    expect(artifactDeletable({ artifactId: 'a', logicalName: 'a', sha256: '', generation: 1 })).toBe(true);
    expect(artifactDeletable({ artifactId: 'a', logicalName: 'a', sha256: '' })).toBe(false);
    expect(artifactDeletable({ artifactId: 'a', logicalName: 'a', sha256: '', generation: 0 })).toBe(false);
  });

  it('validates the snapshot form and sends a new record body', () => {
    const values = { workspaceId: `ws_${'a'.repeat(24)}`, path: ' dist/app.tgz ', logicalName: 'app.tgz', retentionSeconds: '' };
    expect(snapshotSchema.safeParse(values).success).toBe(true);
    expect(snapshotSchema.safeParse({ ...values, retentionSeconds: '30' }).success).toBe(false);
    expect(snapshotSchema.safeParse({ ...values, logicalName: '-x' }).success).toBe(false);
    expect(snapshotBody(values)).toEqual({ workspaceId: values.workspaceId, path: 'dist/app.tgz', logicalName: 'app.tgz', expectedGeneration: 0 });
    expect(snapshotBody({ ...values, retentionSeconds: '3600' })).toMatchObject({ retentionSeconds: 3600 });
  });

  it('accepts only a relative file path inside the workspace as a restore target', () => {
    expect(restorePathError(' dist/app.tgz ')).toBeUndefined();
    expect(restorePathError('  ')).toBe('Give the destination path inside the workspace.');
    expect(restorePathError('/etc/passwd')).toBe('Use a path relative to the workspace root.');
    expect(restorePathError('C:\\x')).toBe('Use a path relative to the workspace root.');
    expect(restorePathError('a/../../b')).toBe('The path cannot leave the workspace.');
    expect(restorePathError('dist/')).toBe('Name a file, not a directory.');
    expect(restorePathError('a'.repeat(1_025))).toBe('Use at most 1024 characters.');
  });

  it('pins the listed hash, sends overwrite only as chosen, and offers no restore without a valid hash', () => {
    const sha = 'a'.repeat(64);
    const artifact = { artifactId: 'art_1', logicalName: 'r.json', sha256: sha };
    const values = { workspaceId: 'ws_1', path: ' out/r.json ', overwrite: false };
    expect(restoreBody(artifact, values)).toEqual({ workspaceId: 'ws_1', path: 'out/r.json', overwrite: false, expectedSha256: sha });
    expect(restoreBody(artifact, { ...values, overwrite: true })).toMatchObject({ overwrite: true, expectedSha256: sha });
    expect(artifactRestorable(artifact)).toBe(true);
    expect(artifactRestorable({ ...artifact, sha256: 'short' })).toBe(false);
    expect(artifactRestorable({ ...artifact, sha256: '' })).toBe(false);
    expect(artifactRestorable({ ...artifact, sha256: 'A'.repeat(64) })).toBe(false);
  });

  it('treats only the existing-destination refusal as resolvable by replacing', () => {
    expect(isDestinationExists('destination file already exists')).toBe(true);
    expect(isDestinationExists('artifact hash mismatch')).toBe(false);
    expect(isDestinationExists('This item changed after you opened it.')).toBe(false);
  });
});
