import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { memoryMigrationResult, memoryMigrationSummary, type MemoryMigrationResult } from './knowledge-model';
import { MemoryMigrationPanel } from './memory-migration-panel';

const counts = { scanned: 2, copied: 2, updated: 0, unchanged: 0, skipped: 0, redacted: 1, pendingBefore: 3 };
const conflict = { memoryId: 'mem_abcdefghijklmnop', scope: 'owner', reason: 'title_in_use' };

describe('memory migration model', () => {
  it('reads a well-formed answer and refuses anything else', () => {
    expect(memoryMigrationResult({ data: { dryRun: true, ...counts, conflicts: [conflict, { memoryId: 1 }], nextCursor: 'mem_abcdefghijklmnop' } }))
      .toEqual({ dryRun: true, ...counts, conflicts: [conflict], nextCursor: 'mem_abcdefghijklmnop' });
    expect(memoryMigrationResult({ data: { dryRun: true, ...counts, copied: -1, conflicts: [] } })).toBeUndefined();
    expect(memoryMigrationResult({ data: { ...counts } })).toBeUndefined();
    expect(memoryMigrationResult(undefined)).toBeUndefined();
  });

  it('summarizes previews and runs in plain sentences', () => {
    const base: MemoryMigrationResult = { dryRun: true, ...counts, conflicts: [] };
    expect(memoryMigrationSummary(base)).toBe('This batch would copy 2 notes and refresh 0. 3 notes still need a copy.');
    expect(memoryMigrationSummary({ ...base, copied: 0, pendingBefore: 0 })).toBe('Every memory note already has a knowledge copy.');
    expect(memoryMigrationSummary({ ...base, dryRun: false, copied: 1, unchanged: 4 })).toBe('Copied 1 note and refreshed 0; 4 were already up to date.');
  });
});

describe('memory migration panel', () => {
  it('writes nothing until a preview is confirmed, then continues from the returned cursor', async () => {
    const user = userEvent.setup();
    const onRun = vi.fn(async (input: { dryRun: boolean; cursor?: string }): Promise<MemoryMigrationResult> => input.dryRun
      ? { dryRun: true, ...counts, conflicts: [conflict] }
      : { dryRun: false, ...counts, conflicts: [conflict], ...(input.cursor ? {} : { nextCursor: 'mem_cursor0123456789' }) });
    render(<MemoryMigrationPanel onRun={onRun} />);

    expect(screen.queryByRole('button', { name: 'Copy this batch' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Preview' }));
    expect(onRun).toHaveBeenLastCalledWith({ dryRun: true, limit: 100 });
    expect(screen.getByRole('list', { name: 'Notes that were not copied' })).toHaveTextContent('mem_abcdefghijklmnop');
    expect(screen.getByText(/Another active memory in the same scope/)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Copy this batch' }));
    expect(onRun).toHaveBeenLastCalledWith({ dryRun: false, limit: 100 });
    expect(screen.getByRole('button', { name: 'Preview next batch' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Preview next batch' }));
    expect(onRun).toHaveBeenLastCalledWith({ dryRun: true, limit: 100, cursor: 'mem_cursor0123456789' });
    await user.click(screen.getByRole('button', { name: 'Copy next batch' }));
    expect(onRun).toHaveBeenLastCalledWith({ dryRun: false, limit: 100, cursor: 'mem_cursor0123456789' });
    expect(screen.getByText('Done: no batch is left.')).toBeInTheDocument();
  });

  it('keeps the last answer when a request fails', async () => {
    const user = userEvent.setup();
    const onRun = vi.fn().mockResolvedValueOnce({ dryRun: true, ...counts, conflicts: [] }).mockRejectedValueOnce(new Error('offline'));
    render(<MemoryMigrationPanel onRun={onRun} />);
    await user.click(screen.getByRole('button', { name: 'Preview' }));
    await user.click(screen.getByRole('button', { name: 'Copy this batch' }));
    expect(screen.getByRole('status')).toHaveTextContent('This batch would copy 2 notes');
  });
});
