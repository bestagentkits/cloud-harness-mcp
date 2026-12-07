import { createHash } from 'node:crypto';
import { z } from 'zod';

/**
 * The emergency checkpoint a workspace gets shortly before its hard wall TTL ends, or at expiry when
 * that notice was missed. The worker builds the patch inside the executor (or a read-only, offline
 * helper), so no repository-controlled Git runs in the runner; this module only checks what came back
 * and renders the artifact.
 */

/** How long before `hardExpiresAt` the checkpoint is taken, at the latest reaper pass that is still this early. */
export const EMERGENCY_CHECKPOINT_LEAD_MS = 60_000;
/** Patch budget per checkpoint; the artifact quota can lower it further. */
export const CHECKPOINT_MAX_PATCH_BYTES = 4_194_304;
export const CHECKPOINT_MAX_FILE_BYTES = 262_144;
/** Room kept for the header, which lists at most 200 skipped files with bounded names. */
export const CHECKPOINT_HEADER_RESERVE_BYTES = 131_072;
/**
 * Room kept in the worker response beside the patch: the envelope and the skipped-file listing, which the
 * worker bounds to 64 KiB of JSON.
 */
export const CHECKPOINT_RESPONSE_RESERVE_BYTES = 131_072;
/** Time the worker spends diffing files; the files it does not reach are skipped as `time-limit`. */
export const CHECKPOINT_TIME_BUDGET_MS = 45_000;
/** The share of the shutdown grace a graceful drain spends on checkpoints, so it never delays the stop. */
export const DRAIN_CHECKPOINT_BUDGET_MS = 5_000;
/** Drain checkpoints that run at once, so a drain does not start a capture in every executor together. */
export const DRAIN_CHECKPOINT_CONCURRENCY = 2;
const MAX_LISTED_PATH_CHARS = 300;

export type CheckpointTrigger = 'pre-expiry' | 'expiry' | 'drain';

export const WorkerCheckpointSchema = z.object({
  patch: z.string(),
  files: z.number().int().min(0),
  patchBytes: z.number().int().min(0),
  skipped: z.array(z.object({ path: z.string(), reason: z.string().max(32) })).max(200),
  skippedCount: z.number().int().min(0)
});
export type WorkerCheckpoint = z.infer<typeof WorkerCheckpointSchema>;

/**
 * Whether the reaper pass at `now` is the one to checkpoint: the hard deadline is still ahead but no
 * later pass would come at least `EMERGENCY_CHECKPOINT_LEAD_MS` before it.
 */
export function emergencyCheckpointDue(hardExpiresAt: number, now: number, reaperIntervalMs: number): boolean {
  return hardExpiresAt > now && hardExpiresAt - now <= EMERGENCY_CHECKPOINT_LEAD_MS + Math.max(0, reaperIntervalMs);
}

/**
 * The patch budget, in JSON bytes, that keeps the whole artifact within the per-artifact quota and the
 * worker response within the output cap the runner reads it under. A response past that cap is cut and
 * cannot be parsed, which would lose the whole checkpoint, so the worker skips files beyond it instead.
 */
export function checkpointPatchBudget(maxArtifactBytes: number, responseMaxBytes: number): number {
  return Math.max(4_096, Math.min(
    CHECKPOINT_MAX_PATCH_BYTES,
    maxArtifactBytes - CHECKPOINT_HEADER_RESERVE_BYTES,
    responseMaxBytes - CHECKPOINT_RESPONSE_RESERVE_BYTES
  ));
}

const safeNamePart = (value: string) => value.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 40);

/** The logical name prefix every checkpoint of one workspace (and repository alias) starts with. */
export function checkpointNamePrefix(workspaceId: string, repositoryAlias?: string): string {
  return ['checkpoint', workspaceId, ...(repositoryAlias ? [safeNamePart(repositoryAlias)] : [])].join('-') + '-';
}

const HEADER_END = '\n# restore: git apply <this file>\n';

/**
 * The SHA-256 of the patch a stored checkpoint artifact carries, without its header (which names the
 * time and trigger), or undefined when the content is not a checkpoint. Listed paths are JSON-quoted, so
 * no header line can contain the end marker.
 */
export function checkpointPatchDigest(content: Buffer): string | undefined {
  const text = content.toString('utf8');
  const end = text.indexOf(HEADER_END);
  if (!text.startsWith('# Cloud Harness emergency checkpoint\n') || end < 0) return undefined;
  return createHash('sha256').update(text.slice(end + HEADER_END.length), 'utf8').digest('hex');
}

/** The SHA-256 of a patch as `checkpointPatchDigest` reads it back from a stored artifact. */
export const patchDigest = (patch: string): string => createHash('sha256').update(patch, 'utf8').digest('hex');

/** A path quoted as JSON, so a name with a newline cannot start a line of its own in the header. */
const listedPath = (path: string) => JSON.stringify(path.length > MAX_LISTED_PATH_CHARS ? `${path.slice(0, MAX_LISTED_PATH_CHARS)}…` : path);

export interface CheckpointArtifactInput {
  readonly workspaceId: string;
  readonly repositoryAlias?: string | undefined;
  readonly trigger: CheckpointTrigger;
  readonly capturedAt: number;
  readonly hardExpiresAt: number;
  readonly checkpoint: WorkerCheckpoint;
}

/**
 * A patch file `git apply` accepts as is: the header lines come before the first `diff --git`, which
 * Git skips. The header records what was captured and every skipped file with its reason.
 */
export function checkpointArtifact(input: CheckpointArtifactInput): { logicalName: string; content: Buffer } {
  const stamp = new Date(input.capturedAt).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const logicalName = `${checkpointNamePrefix(input.workspaceId, input.repositoryAlias)}${input.trigger}-${stamp}`.slice(0, 122) + '.patch';
  const { checkpoint } = input;
  const unlisted = checkpoint.skippedCount - checkpoint.skipped.length;
  const lines = [
    '# Cloud Harness emergency checkpoint',
    `# workspace: ${input.workspaceId}`,
    ...(input.repositoryAlias ? [`# repository: ${listedPath(input.repositoryAlias)}`] : []),
    `# trigger: ${input.trigger}`,
    `# captured: ${new Date(input.capturedAt).toISOString()}`,
    `# hard deadline: ${new Date(input.hardExpiresAt).toISOString()}`,
    `# files: ${checkpoint.files}, patch bytes: ${checkpoint.patchBytes}`,
    '# contents: tracked changes and untracked files Git does not ignore, against HEAD; never .git/ or the environment',
    `# skipped: ${checkpoint.skippedCount}`,
    ...checkpoint.skipped.map((entry) => `#   ${listedPath(entry.path)} (${entry.reason})`),
    ...(unlisted > 0 ? [`#   and ${unlisted} more`] : []),
    '# restore: git apply <this file>',
    ''
  ];
  return { logicalName, content: Buffer.from(`${lines.join('\n')}${checkpoint.patch}`, 'utf8') };
}
