import { describe, expect, it } from 'vitest';
import type { PreparedMutation } from '@/lib/page-actions';
import { describeValue, humanizeKey, riskOf, summarizePreparedRequest } from './prepared-request-summary';

function mutation(overrides: Partial<PreparedMutation> = {}): PreparedMutation {
  return {
    title: 'Create this project?',
    description: 'Creates a project.',
    method: 'POST',
    path: '/projects',
    body: { name: 'Alpha', expectedGeneration: 0 },
    confirmLabel: 'Create project',
    destructive: false,
    invalidate: [],
    ...overrides
  };
}

describe('humanizeKey', () => {
  it('turns camelCase, snake_case and acronyms into sentence case', () => {
    expect(humanizeKey('expectedGeneration')).toBe('Expected generation');
    expect(humanizeKey('network_profile')).toBe('Network profile');
    expect(humanizeKey('repoURLPath')).toBe('Repo url path');
    expect(humanizeKey('name')).toBe('Name');
  });
});

describe('describeValue', () => {
  it('renders primitives readably', () => {
    expect(describeValue(true)).toBe('yes');
    expect(describeValue(false)).toBe('no');
    expect(describeValue(null)).toBe('none');
    expect(describeValue('')).toBe('(empty)');
    expect(describeValue(3)).toBe('3');
  });

  it('lists short primitive arrays and summarises the rest', () => {
    expect(describeValue([])).toBe('none');
    expect(describeValue(['a', 'b'])).toBe('a, b');
    expect(describeValue([1, 2, 3, 4, 5, 6, 7])).toBe('1, 2, 3, 4, 5 and 2 more');
    expect(describeValue([{ a: 1 }])).toBe('1 item (see raw payload)');
    expect(describeValue({ a: 1, b: 2 })).toBe('2 settings (see raw payload)');
  });

  it('clips long strings', () => {
    const text = describeValue('x'.repeat(500));
    expect(text.length).toBe(160);
    expect(text.endsWith('…')).toBe(true);
  });
});

describe('summarizePreparedRequest', () => {
  it('summarises the body field by field in request order', () => {
    expect(summarizePreparedRequest(mutation())).toEqual({
      risk: 'change',
      riskLabel: 'Change',
      effect: 'Creates or starts something',
      fields: [{ label: 'Name', value: 'Alpha' }, { label: 'Expected generation', value: '0' }]
    });
  });

  it('ranks irreversible above destructive above an ordinary change', () => {
    expect(riskOf({ destructive: false })).toBe('change');
    expect(riskOf({ destructive: true })).toBe('destructive');
    expect(riskOf({ destructive: true, irreversible: true })).toBe('irreversible');
    expect(summarizePreparedRequest(mutation({ method: 'DELETE', body: undefined, destructive: true, irreversible: true }))).toMatchObject({
      risk: 'irreversible', riskLabel: 'Irreversible', effect: 'Removes something', fields: []
    });
  });
});
