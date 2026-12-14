/**
 * Linear-time redaction of URL userinfo (`scheme://user:password@`). It produces exactly the
 * output of `text.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, `$1${placeholder}@`)`,
 * which backtracks quadratically on a long scheme-like run such as `a-a-a-…`: every word
 * boundary starts a scan to the end of the run looking for `://`.
 *
 * Each piece of that regex can match only one way. The scheme cannot contain `:`, so it must
 * be the whole scheme-character run that ends right before a `://`. The user part cannot
 * contain `:`, so it runs up to the next `:`. The password cannot contain `@`, so it runs up
 * to the next `@`. The scan therefore anchors on each `://`, walks back over its scheme run
 * once, and walks forward over the user and password once. A user or password scan stops at
 * the next `/`, which every following `://` contains, so no character is scanned more than
 * a bounded number of times.
 */
export function redactUrlUserinfo(text: string, placeholder: string): string {
  if (!text.includes('://')) return text;
  let out = '';
  let pos = 0;
  for (let at = text.indexOf('://'); at >= 0; at = text.indexOf('://', at + 1)) {
    let runStart = at;
    while (runStart > pos && isSchemeChar(text.charCodeAt(runStart - 1))) runStart -= 1;
    if (!hasSchemeStart(text, runStart, at)) continue;
    const end = userinfoEnd(text, at + 3);
    if (end < 0) continue;
    out += `${text.slice(pos, at + 3)}${placeholder}@`;
    pos = end;
    at = end - 1;
  }
  return out + text.slice(pos);
}

/** Whether `[from, to)` holds a letter at a word boundary, where the regex's `\b[a-z]` can start. */
function hasSchemeStart(text: string, from: number, to: number): boolean {
  for (let at = from; at < to; at += 1) {
    if (isLetter(text.charCodeAt(at)) && (at === 0 || !isWordChar(text.charCodeAt(at - 1)))) return true;
  }
  return false;
}

/** End of `user:password@` starting at `start` (one past the `@`), or -1 if it is not there. */
function userinfoEnd(text: string, start: number): number {
  let at = start;
  while (at < text.length && !endsUserinfoPart(text[at]!) && text[at] !== ':') at += 1;
  if (at === start || text[at] !== ':') return -1;
  const passwordStart = at + 1;
  at = passwordStart;
  while (at < text.length && !endsUserinfoPart(text[at]!)) at += 1;
  if (at === passwordStart || text[at] !== '@') return -1;
  return at + 1;
}

const WHITESPACE = /\s/;
const endsUserinfoPart = (char: string) => char === '/' || char === '@' || WHITESPACE.test(char);
const isLetter = (code: number) => (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
const isDigit = (code: number) => code >= 48 && code <= 57;
const isWordChar = (code: number) => isLetter(code) || isDigit(code) || code === 95;
const isSchemeChar = (code: number) => isLetter(code) || isDigit(code) || code === 43 || code === 45 || code === 46;
