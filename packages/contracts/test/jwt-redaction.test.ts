import { describe, expect, it } from 'vitest';
import { redactJwtShapes, type JwtRedactionOptions } from '../src/jwt-redaction.js';

const MIB = 1024 * 1024;
const BUDGET_MS = 1_500;
const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJvcGVyYXRvciJ9.c2lnbmF0dXJlLXZhbHVl';

/** The regex each caller used before the linear scan; the scan must reproduce it exactly. */
function reference(text: string, { minSegment: n, placeholder, wordEnd }: JwtRedactionOptions) {
  const pattern = new RegExp(`\\beyJ[A-Za-z0-9_-]{${n},}\\.[A-Za-z0-9_-]{${n},}\\.[A-Za-z0-9_-]{${n},}${wordEnd ? '\\b' : ''}`, 'g');
  let count = 0;
  return { text: text.replace(pattern, () => { count += 1; return placeholder; }), count };
}

const VARIANTS: JwtRedactionOptions[] = [
  { minSegment: 8, placeholder: '[redacted]' },
  { minSegment: 10, placeholder: '[REDACTED_JWT]', wordEnd: true },
  { minSegment: 8, placeholder: '[R]', wordEnd: true },
  { minSegment: 10, placeholder: '[R]' }
];

/** Deterministic PRNG so a failing case can be reproduced from its seed. */
function mulberry32(seed: number) {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const PIECES = ['eyJ', 'eyJ', '.', '.', '-', '--', '_', 'a', 'ab', 'abcdefgh', 'abcdefghij', 'abcd', ' ', 'x.y', '9', 'é', '[', JWT];

describe('redactJwtShapes', () => {
  it.each(VARIANTS)('matches the reference regex on generated input (%o)', (options) => {
    const random = mulberry32(817 + options.minSegment);
    let matched = 0;
    for (let round = 0; round < 4_000; round += 1) {
      const length = 1 + Math.floor(random() * 24);
      let text = '';
      for (let i = 0; i < length; i += 1) text += PIECES[Math.floor(random() * PIECES.length)];
      const expected = reference(text, options);
      expect(redactJwtShapes(text, options), JSON.stringify(text)).toEqual(expected);
      matched += expected.count;
    }
    // The generator must reach real matches, not only the no-match path.
    expect(matched).toBeGreaterThan(500);
  });

  it('redacts a JWT and keeps the text around it', () => {
    expect(redactJwtShapes(`token=${JWT}; next`, VARIANTS[0]!)).toEqual({ text: 'token=[redacted]; next', count: 1 });
    expect(redactJwtShapes(`a-${JWT}--.rest`, VARIANTS[1]!)).toEqual({ text: 'a-[REDACTED_JWT]--.rest', count: 1 });
    expect(redactJwtShapes('no tokens here', VARIANTS[0]!)).toEqual({ text: 'no tokens here', count: 0 });
  });

  const hostile: Array<[string, string]> = [
    ['a dotless run of -eyJ', '-eyJ'.repeat(MIB / 4)],
    ['short first segments', `eyJ${'a'.repeat(7)}.`.repeat(Math.ceil(MIB / 11))],
    ['two-segment tokens', `-eyJ${'a'.repeat(9)}.${'b'.repeat(9)}`.repeat(Math.ceil(MIB / 23))],
    ['hyphen-padded third segments', `eyJ${'a'.repeat(10)}.${'b'.repeat(10)}.c${'-'.repeat(40)}.`.repeat(Math.ceil(MIB / 66))],
    ['eyJ without a boundary', `x${'eyJ'.repeat(MIB / 3)}.${'b'.repeat(10)}.${'c'.repeat(10)}`]
  ];

  it.each(hostile)('scans 1 MiB of %s in linear time', (_name, text) => {
    expect(text.length).toBeGreaterThanOrEqual(MIB);
    for (const options of VARIANTS.slice(0, 2)) {
      const started = performance.now();
      const result = redactJwtShapes(text, options);
      expect(performance.now() - started).toBeLessThan(BUDGET_MS);
      expect(typeof result.text).toBe('string');
    }
  });
});
