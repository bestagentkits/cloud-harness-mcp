import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// Status tones are used as text colour (badges, inline warnings), so each one must reach WCAG AA
// (4.5:1) against the page background, cards, popovers and the muted fill of its own theme.
const css = readFileSync(join(__dirname, 'tokens.css'), 'utf8');

function block(selector: string): string {
  const start = css.indexOf(`${selector} {`);
  if (start < 0) throw new Error(`missing ${selector}`);
  return css.slice(start, css.indexOf('}', start));
}

function token(source: string, name: string): [number, number, number] {
  const match = new RegExp(`--${name}: oklch\\(([\\d.]+) ([\\d.]+) ([\\d.]+)\\)`).exec(source);
  if (!match) throw new Error(`missing --${name}`);
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function luminance([l, c, h]: [number, number, number]): number {
  const a = c * Math.cos((h * Math.PI) / 180);
  const b = c * Math.sin((h * Math.PI) / 180);
  const lp = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const mp = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const sp = (l - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const clamp = (value: number) => Math.min(1, Math.max(0, value));
  const red = clamp(4.0767416621 * lp - 3.3077115913 * mp + 0.2309699292 * sp);
  const green = clamp(-1.2684380046 * lp + 2.6097574011 * mp - 0.3413193965 * sp);
  const blue = clamp(-0.0041960863 * lp - 0.7034186147 * mp + 1.707614701 * sp);
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

function contrast(first: [number, number, number], second: [number, number, number]): number {
  const [high, low] = [luminance(first), luminance(second)].sort((x, y) => y - x);
  return (high! + 0.05) / (low! + 0.05);
}

describe.each([
  ['light', block(':root')],
  ['dark', block(":root[data-theme='dark']")]
])('%s theme status tones', (_theme, source) => {
  it.each(['success', 'warning', 'info', 'destructive'])('%s reads at AA on the background, surface, popover and muted fills', (tone) => {
    for (const surface of ['background', 'surface', 'popover', 'muted']) {
      expect(contrast(token(source, tone), token(source, surface))).toBeGreaterThanOrEqual(4.5);
    }
  });
});
