/**
 * Linear-time redaction of JWT-shaped text: `eyJ` plus three dot-separated base64url
 * segments. It replaces the regex `\beyJ[A-Za-z0-9_-]{n,}\.[A-Za-z0-9_-]{n,}\.[A-Za-z0-9_-]{n,}`
 * (and, with `wordEnd`, the same regex followed by `\b`), which backtracks quadratically on a
 * long run of `-eyJ` without dots: every `-eyJ` is a word-boundary start that rescans the
 * rest of the run before failing. The scan below produces the same output as those regexes
 * while touching each character a bounded number of times.
 *
 * It is shared by the API and the runner, which cannot import from each other.
 */
export type JwtRedactionOptions = {
  /** Minimum length of each segment, counting the first after `eyJ` (the regex's `{n,}`). */
  minSegment: number;
  /** Text that replaces each match. */
  placeholder: string;
  /**
   * Require the match to end on a word character, like a trailing `\b`: trailing `-` of the
   * third segment stay outside the match and do not count towards its minimum length.
   */
  wordEnd?: boolean;
};

const JWT_RUN = /[A-Za-z0-9_.-]+/g;

/** Redacts every JWT-shaped token and reports how many it replaced. Never throws on a string. */
export function redactJwtShapes(text: string, options: JwtRedactionOptions): { text: string; count: number } {
  if (!text.includes('eyJ')) return { text, count: 0 };
  const { minSegment, placeholder, wordEnd = false } = options;
  let count = 0;
  const redacted = text.replace(JWT_RUN, (run) => {
    if (!run.includes('eyJ')) return run;
    // A match starts at a word boundary, which inside a run is a segment start or a `-`,
    // and spans whole segments except for trailing `-` dropped by `wordEnd`.
    const segments = run.split('.');
    const out: string[] = [];
    let index = 0;
    while (index < segments.length) {
      const segment = segments[index]!;
      const third = index + 2 < segments.length ? segments[index + 2]! : '';
      const thirdKept = wordEnd ? trimTrailingHyphens(third) : third;
      const start = index + 2 < segments.length
        && segments[index + 1]!.length >= minSegment
        && thirdKept.length >= minSegment
        ? firstBoundaryEyj(segment) : -1;
      if (start >= 0 && segment.length - start - 3 >= minSegment) {
        out.push(`${segment.slice(0, start)}${placeholder}${third.slice(thirdKept.length)}`);
        count += 1;
        index += 3;
      } else {
        out.push(segment);
        index += 1;
      }
    }
    return out.join('.');
  });
  return { text: redacted, count };
}

/** Offset of the first `eyJ` at a word boundary within a segment, or -1. */
function firstBoundaryEyj(segment: string): number {
  for (let at = segment.indexOf('eyJ'); at >= 0; at = segment.indexOf('eyJ', at + 1)) {
    if (at === 0 || segment[at - 1] === '-') return at;
  }
  return -1;
}

function trimTrailingHyphens(segment: string): string {
  let end = segment.length;
  while (end > 0 && segment[end - 1] === '-') end -= 1;
  return segment.slice(0, end);
}
