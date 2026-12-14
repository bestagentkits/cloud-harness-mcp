import type { ActionEventDetail } from 'dewee-webchat';

/**
 * The docked assistant's step timeline: which page actions the agent called in this tab and how
 * each ended. It keeps the action name and outcome only, never arguments, results or error
 * text (those can quote page data), and lives in component memory, never in browser storage.
 */

export type TimelineStatus = 'running' | 'ok' | 'error' | 'denied' | 'unknown';

export type TimelineEntry = { id: string; name: string; status: TimelineStatus };

export const MAX_TIMELINE_ENTRIES = 20;

const ENDED: readonly TimelineStatus[] = ['ok', 'error', 'denied'];
const NAME = /^[a-z][a-z0-9_.-]{0,63}$/u;

function endedStatus(status: unknown): TimelineStatus {
  return typeof status === 'string' && (ENDED as readonly string[]).includes(status) ? (status as TimelineStatus) : 'unknown';
}

/** Applies one `dewee:action` event; returns the same array when the event is not usable. */
export function applyActionEvent(entries: readonly TimelineEntry[], detail: Pick<ActionEventDetail, 'phase' | 'id' | 'name' | 'status'>): readonly TimelineEntry[] {
  if (typeof detail.id !== 'string' || !detail.id || typeof detail.name !== 'string' || !NAME.test(detail.name)) return entries;
  if (detail.phase === 'start') {
    const next = [...entries.filter((entry) => entry.id !== detail.id), { id: detail.id, name: detail.name, status: 'running' as const }];
    return next.slice(-MAX_TIMELINE_ENTRIES);
  }
  if (detail.phase === 'result') {
    const status = endedStatus(detail.status);
    if (!entries.some((entry) => entry.id === detail.id)) return [...entries, { id: detail.id, name: detail.name, status }].slice(-MAX_TIMELINE_ENTRIES);
    return entries.map((entry) => (entry.id === detail.id ? { ...entry, status } : entry));
  }
  return entries;
}

export const TIMELINE_STATUS_LABELS: Record<TimelineStatus, string> = {
  running: 'Running',
  ok: 'Done',
  error: 'Failed',
  denied: 'Declined',
  unknown: 'Ended'
};
