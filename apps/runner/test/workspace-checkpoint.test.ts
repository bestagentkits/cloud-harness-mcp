import { describe, expect, it } from 'vitest';
import {
  CHECKPOINT_MAX_PATCH_BYTES, CHECKPOINT_RESPONSE_RESERVE_BYTES, EMERGENCY_CHECKPOINT_LEAD_MS, checkpointArtifact, checkpointNamePrefix, checkpointPatchBudget,
  checkpointPatchDigest, emergencyCheckpointDue, patchDigest
} from '../src/workspace-checkpoint.js';

describe('emergency checkpoint timing', () => {
  const now = 1_000_000_000;
  it('is due on the last reaper pass that still comes at least the lead time before the deadline', () => {
    const interval = 30_000;
    expect(emergencyCheckpointDue(now + EMERGENCY_CHECKPOINT_LEAD_MS + interval + 1, now, interval)).toBe(false);
    expect(emergencyCheckpointDue(now + EMERGENCY_CHECKPOINT_LEAD_MS + interval, now, interval)).toBe(true);
    expect(emergencyCheckpointDue(now + 1, now, interval)).toBe(true);
  });

  it('is never due once the deadline has passed; expiry takes over from there', () => {
    expect(emergencyCheckpointDue(now, now, 30_000)).toBe(false);
    expect(emergencyCheckpointDue(now - 1, now, 30_000)).toBe(false);
  });
});

describe('checkpoint artifact', () => {
  const base = { workspaceId: 'ws_aaaaaaaaaaaaaaaaaaaaaaaa', trigger: 'pre-expiry' as const, capturedAt: Date.UTC(2026, 11, 6, 5, 9, 11), hardExpiresAt: Date.UTC(2026, 11, 6, 5, 10, 11) };

  it('keeps the patch within the artifact quota and the fixed ceiling', () => {
    expect(checkpointPatchBudget(268_435_456, 67_108_864)).toBe(CHECKPOINT_MAX_PATCH_BYTES);
    expect(checkpointPatchBudget(1_048_576, 67_108_864)).toBeLessThan(1_048_576);
  });

  it('keeps the worker response within the output cap it is read under', () => {
    // The default cap: max(MAX_OUTPUT_BYTES, 256 KiB) * 6 + 8 KiB.
    const cap = 262_144 * 6 + 8_192;
    expect(checkpointPatchBudget(16_777_216, cap)).toBe(cap - CHECKPOINT_RESPONSE_RESERVE_BYTES);
    expect(checkpointPatchBudget(16_777_216, cap)).toBeLessThan(CHECKPOINT_MAX_PATCH_BYTES);
  });

  it('names the artifact within the store pattern and records every skipped file', () => {
    const { logicalName, content } = checkpointArtifact({
      ...base, repositoryAlias: 'api/server',
      checkpoint: { patch: 'diff --git a/x b/x\n', files: 1, patchBytes: 19, skipped: [{ path: '.env', reason: 'credential-like' }], skippedCount: 3 }
    });
    expect(logicalName).toBe('checkpoint-ws_aaaaaaaaaaaaaaaaaaaaaaaa-api-server-pre-expiry-20261206T050911Z.patch');
    expect(logicalName).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);
    const text = content.toString('utf8');
    expect(text).toContain('#   ".env" (credential-like)');
    expect(text).toContain('#   and 2 more');
    expect(text.endsWith('diff --git a/x b/x\n')).toBe(true);
  });

  it('cannot be made to start a diff in the header by a crafted file name', () => {
    const { content } = checkpointArtifact({
      ...base,
      checkpoint: { patch: '', files: 0, patchBytes: 0, skipped: [{ path: 'evil\ndiff --git a/.bashrc b/.bashrc', reason: 'binary' }], skippedCount: 1 }
    });
    expect(content.toString('utf8').split('\n').filter((line) => line.startsWith('diff --git'))).toEqual([]);
  });

  it('reads back the digest of the stored patch whatever the header says', () => {
    const patch = 'diff --git a/a.txt b/a.txt\n+one\n';
    const checkpoint = { patch, files: 1, patchBytes: patch.length, skipped: [{ path: '# restore: git apply <this file>', reason: 'binary' }], skippedCount: 1 };
    const first = checkpointArtifact({ ...base, checkpoint });
    const later = checkpointArtifact({ ...base, trigger: 'drain', capturedAt: base.capturedAt + 60_000, checkpoint });
    expect(checkpointPatchDigest(first.content)).toBe(patchDigest(patch));
    expect(checkpointPatchDigest(later.content)).toBe(patchDigest(patch));
    expect(checkpointPatchDigest(Buffer.from(patch))).toBeUndefined();
    expect(later.logicalName.startsWith(checkpointNamePrefix(base.workspaceId))).toBe(true);
  });
});
