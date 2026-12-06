import { describe, expect, it } from 'vitest';
import { applyActionEvent, MAX_TIMELINE_ENTRIES, type TimelineEntry } from './action-timeline';

describe('applyActionEvent', () => {
  it('records a start and settles it with the result status', () => {
    let entries: readonly TimelineEntry[] = [];
    entries = applyActionEvent(entries, { phase: 'start', id: 'c1', name: 'projects.create' });
    expect(entries).toEqual([{ id: 'c1', name: 'projects.create', status: 'running' }]);
    entries = applyActionEvent(entries, { phase: 'result', id: 'c1', name: 'projects.create', status: 'denied' });
    expect(entries).toEqual([{ id: 'c1', name: 'projects.create', status: 'denied' }]);
  });

  it('keeps only the name and status, never arguments, results or errors', () => {
    const detail = { phase: 'result', id: 'c2', name: 'navigate', status: 'error', args: { token: 'sk-secret' }, result: { secret: 'x' }, error: 'boom sk-secret' } as const;
    const entries = applyActionEvent([], detail);
    expect(entries).toEqual([{ id: 'c2', name: 'navigate', status: 'error' }]);
    expect(JSON.stringify(entries)).not.toContain('sk-secret');
  });

  it('ignores malformed events and maps unknown statuses to a neutral end', () => {
    const empty: readonly TimelineEntry[] = [];
    expect(applyActionEvent(empty, { phase: 'start', id: '', name: 'navigate' })).toBe(empty);
    expect(applyActionEvent(empty, { phase: 'start', id: 'c3', name: 'Not A Name <script>' })).toBe(empty);
    expect(applyActionEvent(empty, { phase: 'result', id: 'c4', name: 'navigate', status: 'weird' as never })).toEqual([{ id: 'c4', name: 'navigate', status: 'unknown' }]);
  });

  it('caps the timeline to the newest entries', () => {
    let entries: readonly TimelineEntry[] = [];
    for (let index = 0; index < MAX_TIMELINE_ENTRIES + 5; index += 1) entries = applyActionEvent(entries, { phase: 'start', id: `c${index}`, name: 'navigate' });
    expect(entries).toHaveLength(MAX_TIMELINE_ENTRIES);
    expect(entries[0]?.id).toBe('c5');
  });
});
