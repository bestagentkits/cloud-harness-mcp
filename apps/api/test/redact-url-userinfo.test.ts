import { describe, expect, it } from 'vitest';
import { redactUrlUserinfo } from '../src/redact-url-userinfo.js';

const MIB = 1024 * 1024;
const PLACEHOLDER = '[redacted]';
/** The regex the page-context sanitizer used before the linear scan; the scan must match it exactly. */
const reference = (text: string) => text.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, `$1${PLACEHOLDER}@`);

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

// Includes non-ASCII look-alikes (Kelvin sign, long s) that a case-insensitive regex must not
// treat as letters, and non-ASCII whitespace that `\s` does match.
const PIECES = ['://', '://', ':', ':', '/', '@', '@', 'a', 'Z', 'http', 'x-', '+', '.', '-', '_', '9', ' ', '\t', '\u00a0', '\u212a', '\u017f', 'é', 'u:p@', 'https://user:pass@'];

describe('redactUrlUserinfo', () => {
  it('matches the reference regex on generated input', () => {
    const random = mulberry32(819);
    let matched = 0;
    for (let round = 0; round < 20_000; round += 1) {
      const length = 1 + Math.floor(random() * 16);
      let text = '';
      for (let i = 0; i < length; i += 1) text += PIECES[Math.floor(random() * PIECES.length)];
      const expected = reference(text);
      expect(redactUrlUserinfo(text, PLACEHOLDER), JSON.stringify(text)).toBe(expected);
      if (expected !== text) matched += 1;
    }
    // The generator must reach real matches, not only the no-match path.
    expect(matched).toBeGreaterThan(2_000);
  });

  it('redacts userinfo and keeps the scheme, host and surrounding text', () => {
    expect(redactUrlUserinfo('clone https://user:p@ss:w0rd@example.com/repo now', PLACEHOLDER))
      .toBe('clone https://[redacted]@ss:w0rd@example.com/repo now');
    expect(redactUrlUserinfo('x_https://u:p@h and git+ssh://a:b@c', PLACEHOLDER)).toBe('x_https://u:p@h and git+ssh://[redacted]@c');
    expect(redactUrlUserinfo('https://example.com/a:b@c', PLACEHOLDER)).toBe('https://example.com/a:b@c');
  });

  const hostile: Array<[string, string]> = [
    ['a- runs', 'a-'.repeat(MIB / 2)],
    ['a. runs', 'a.'.repeat(MIB / 2)],
    ['-eyJ runs', '-eyJ'.repeat(MIB / 4)],
    ['a scheme run ending in ://', `${'a-'.repeat(MIB / 2)}://u:p@h`],
    ['repeated schemes without a password', 'a://x:'.repeat(Math.ceil(MIB / 6))],
    ['repeated schemes without @', 'a://x:y'.repeat(Math.ceil(MIB / 7))],
    ['a long user without a colon', `a://${'u'.repeat(MIB)}`],
    ['a long password without @', `a://u:${'p:'.repeat(MIB / 2)}`]
  ];

  it.each(hostile)('scans 1 MiB of %s in linear time', (_name, text) => {
    expect(text.length).toBeGreaterThanOrEqual(MIB);
    const started = performance.now();
    redactUrlUserinfo(text, PLACEHOLDER);
    expect(performance.now() - started).toBeLessThan(1_500);
  });
});
