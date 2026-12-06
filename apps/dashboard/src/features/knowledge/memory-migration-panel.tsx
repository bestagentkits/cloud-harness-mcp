import { useState } from 'react';
import { Button } from '@/components/ui/button';
import {
  MEMORY_MIGRATION_BATCH, type MemoryMigrationInput, type MemoryMigrationResult, memoryMigrationSummary, MIGRATION_REASON_LABELS
} from './knowledge-model';

/**
 * The owner-initiated copy of legacy memory notes into knowledge. Nothing is written until the
 * owner previews a batch and then confirms it; each run is one bounded batch, resumed with the
 * returned cursor. The copy never edits or deletes a memory note, and conflicts name only the
 * note's id and the reason, never its title or content.
 */
export function MemoryMigrationPanel({ onRun }: {
  /** Sends one `POST /knowledge/memory-migration`; resolves with the parsed answer, or rejects (the caller's toast explains). */
  onRun: (input: MemoryMigrationInput) => Promise<MemoryMigrationResult | undefined>;
}) {
  const [result, setResult] = useState<MemoryMigrationResult>();
  // The cursor the next batch starts after; undefined is the first batch.
  const [cursor, setCursor] = useState<string>();
  const [busy, setBusy] = useState(false);

  const run = async (dryRun: boolean) => {
    setBusy(true);
    try {
      const answer = await onRun({ dryRun, limit: MEMORY_MIGRATION_BATCH, ...(cursor ? { cursor } : {}) });
      if (!answer) return;
      setResult(answer);
      if (!dryRun) setCursor(answer.nextCursor);
    } catch {
      // The mutation's toast explains the failure; the last answer stays on screen.
    } finally {
      setBusy(false);
    }
  };

  const previewed = result?.dryRun === true;
  const finished = result !== undefined && !result.dryRun && result.nextCursor === undefined;

  return (
    <section aria-labelledby="memory-migration-heading" className="grid gap-3 rounded-lg border bg-surface p-4">
      <div className="grid gap-1">
        <h2 id="memory-migration-heading" className="text-base font-semibold">Copy memory notes into knowledge</h2>
        <p className="max-w-prose text-sm text-muted-foreground">
          The runner copies memory notes written with the deprecated memories_* tools into knowledge when it starts; this panel copies anything left.
          The copy removes secret values, keeps every note in place, and can run again safely. Preview a batch first.
        </p>
      </div>
      {result ? (
        <div className="grid gap-2" role="status">
          <p className="text-sm">{memoryMigrationSummary(result)}</p>
          <p className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground tabular-nums">
            <span>Scanned {result.scanned}</span>
            <span>Unchanged {result.unchanged}</span>
            <span>Skipped {result.skipped}</span>
            <span>Secrets removed from {result.redacted}</span>
            <span>Conflicts {result.conflicts.length}</span>
          </p>
          {result.conflicts.length ? (
            <ul className="grid gap-1 text-sm" aria-label="Notes that were not copied">
              {result.conflicts.map((conflict) => (
                <li key={conflict.memoryId} className="break-words">
                  <span className="font-mono text-xs">{conflict.memoryId}</span>{' '}
                  <span className="text-muted-foreground">{MIGRATION_REASON_LABELS[conflict.reason] ?? conflict.reason}</span>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => { void run(true); }}>
          {cursor ? 'Preview next batch' : 'Preview'}
        </Button>
        {previewed ? (
          <Button type="button" size="sm" disabled={busy} aria-busy={busy || undefined} onClick={() => { void run(false); }}>
            {busy ? 'Copying…' : cursor ? 'Copy next batch' : 'Copy this batch'}
          </Button>
        ) : null}
        {finished ? <span className="self-center text-sm text-muted-foreground">Done: no batch is left.</span> : null}
      </div>
    </section>
  );
}
