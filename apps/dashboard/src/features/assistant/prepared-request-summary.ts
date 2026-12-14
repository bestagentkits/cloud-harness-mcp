import type { PreparedMutation } from '@/lib/page-actions';

/**
 * Turns a prepared BFF request into the plain-language card the owner reads before confirming.
 * The card is a reading aid only: the exact method, path and JSON body stay one click away
 * ("Inspect raw payload") and are what is sent. Values are shown as the request carries them;
 * a prepared body never holds a secret (`page-actions.ts`), so nothing here redacts.
 */

export type RequestRisk = 'change' | 'destructive' | 'irreversible';

export type SummaryField = { label: string; value: string };

export type PreparedRequestSummary = {
  risk: RequestRisk;
  riskLabel: string;
  /** What kind of change the method makes, in words. */
  effect: string;
  fields: SummaryField[];
};

const MAX_VALUE_LENGTH = 160;
const MAX_LIST_ITEMS = 5;

const EFFECTS: Record<PreparedMutation['method'], string> = {
  POST: 'Creates or starts something',
  PATCH: 'Changes existing settings',
  DELETE: 'Removes something'
};

const RISK_LABELS: Record<RequestRisk, string> = {
  change: 'Change',
  destructive: 'Destructive',
  irreversible: 'Irreversible'
};

/** `expectedGeneration` → "Expected generation", `network_profile` → "Network profile". */
export function humanizeKey(key: string): string {
  const words = key
    .replace(/[_-]+/gu, ' ')
    .replace(/([a-z0-9])([A-Z])/gu, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/gu, '$1 $2')
    .trim()
    .toLowerCase();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : key;
}

function clip(text: string): string {
  return text.length > MAX_VALUE_LENGTH ? `${text.slice(0, MAX_VALUE_LENGTH - 1)}…` : text;
}

function isPrimitive(value: unknown): value is string | number | boolean | null {
  return value === null || ['string', 'number', 'boolean'].includes(typeof value);
}

function primitiveText(value: string | number | boolean | null): string {
  if (value === null) return 'none';
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  if (typeof value === 'string') return value === '' ? '(empty)' : value;
  return String(value);
}

/** One readable line per value; nested structure is summarised and left to the raw payload. */
export function describeValue(value: unknown): string {
  if (isPrimitive(value)) return clip(primitiveText(value));
  if (Array.isArray(value)) {
    if (value.length === 0) return 'none';
    if (value.every(isPrimitive)) {
      const shown = value.slice(0, MAX_LIST_ITEMS).map(primitiveText).join(', ');
      return clip(value.length > MAX_LIST_ITEMS ? `${shown} and ${value.length - MAX_LIST_ITEMS} more` : shown);
    }
    return `${value.length} ${value.length === 1 ? 'item' : 'items'} (see raw payload)`;
  }
  if (value && typeof value === 'object') {
    const count = Object.keys(value).length;
    return `${count} ${count === 1 ? 'setting' : 'settings'} (see raw payload)`;
  }
  return 'not shown (see raw payload)';
}

export function riskOf(mutation: Pick<PreparedMutation, 'destructive' | 'irreversible'>): RequestRisk {
  if (mutation.irreversible) return 'irreversible';
  return mutation.destructive ? 'destructive' : 'change';
}

export function summarizePreparedRequest(mutation: PreparedMutation): PreparedRequestSummary {
  const risk = riskOf(mutation);
  const fields = Object.entries(mutation.body ?? {})
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => ({ label: humanizeKey(key), value: describeValue(value) }));
  return { risk, riskLabel: RISK_LABELS[risk], effect: EFFECTS[mutation.method], fields };
}
