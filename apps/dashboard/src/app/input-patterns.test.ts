import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const srcDir = join(dirname(fileURLToPath(import.meta.url)), '..');

// Browsers compile an input's `pattern` with the `v` flag, where an unescaped `-` at the
// end of a character class is a syntax error: the browser then ignores the attribute and
// the field silently loses its validation.
function patternAttributes(): Array<{ file: string; pattern: string }> {
  return readdirSync(srcDir, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.tsx'))
    .flatMap((file) => [...readFileSync(join(srcDir, file), 'utf8').matchAll(/pattern="([^"]*)"/g)]
      .map((match) => ({ file, pattern: match[1]! })));
}

describe('input patterns', () => {
  it('finds the input patterns it checks', () => {
    expect(patternAttributes().length).toBeGreaterThan(0);
  });

  it.each(patternAttributes())('compiles $pattern in $file the way the browser does', ({ pattern }) => {
    expect(() => new RegExp(`^(?:${pattern})$`, 'v')).not.toThrow();
  });
});
