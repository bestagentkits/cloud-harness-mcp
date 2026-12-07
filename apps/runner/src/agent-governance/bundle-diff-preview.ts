import { APPROVAL_DETAIL_LIMITS, type ApprovalDiffPreview } from '@cloud-harness/contracts';
import { redactSecretPatterns } from '../agent-trace-recorder.js';
import { isSecretPath, pathSegments } from './sensitive-paths.js';

/**
 * Owner-facing line diffs of a review bundle's staged edits. Each preview is one unified hunk around the
 * changed region (common leading and trailing lines trimmed, a few lines of context kept). The whole hunk
 * is redacted for credential-shaped text before it is cut, and the cut lands on a line boundary when one
 * exists, so no cut can split a secret the redactor would have matched. A credential-like path is never
 * previewed, and an entry whose base or staged text holds a private key anywhere (a marker line, a
 * base64-encoded PEM, a PuTTY key file, a private JWK) is withheld: a hunk inside a key carries only body lines, which no
 * pattern can recognise once the BEGIN line is cut away. A bare base64 key body with no marker at all
 * cannot be recognised.
 */

const CONTEXT_LINES = 3;
/**
 * PEM, OpenSSH, encrypted, PGP (`PRIVATE KEY BLOCK`) and RFC 4716 (`---- BEGIN SSH2 ... ----`) private
 * keys, BEGIN or END line, any case.
 */
const PRIVATE_KEY_MARKER = /-{4,5} ?(?:BEGIN|END) [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)? ?-{4,5}/iu;
/**
 * `-----BEGIN` in base64 at each of the three byte alignments, only the characters it fixes: a PEM
 * stored base64-encoded, such as a Kubernetes Secret's `tls.key`, under any field name.
 */
const BASE64_PEM_MARKER = /LS0tLS1CRUdJT|0tLS0tQkVHSU|tLS0tLUJFR0lO/u;
/** A PuTTY key file (`PuTTY-User-Key-File-3: ssh-ed25519`), whose private lines carry no marker of their own. */
const PUTTY_KEY_MARKER = /PuTTY-User-Key-File-\d+[ \t]*:/u;
/** `PuTTY-User-Key-File-` in base64 at each of the three byte alignments, only the characters it fixes. */
const BASE64_PUTTY_MARKER = /UHVUVFktVXNlci1LZXktRmls|B1VFRZLVVzZXItS2V5LUZpbGUt|QdVRUWS1Vc2VyLUtleS1GaWxl/u;
/**
 * A JSON Web Key with a private member: `kty` together with `d`, as JSON, as an escaped JSON string
 * (`\"kty\"`) or as YAML (`kty:`).
 */
const JWK_TYPE = /(?<![A-Za-z0-9_])\\?["']?kty\\?["']?[ \t]*:/u;
const JWK_PRIVATE = /(?<![A-Za-z0-9_])\\?["']?d\\?["']?[ \t]*:/u;

export type PreviewEntry = {
  path: string;
  /** Null when the path did not exist when first staged. */
  baseSha256: string | null;
  /** Null when the base was absent, binary or too large to keep. */
  baseContent: string | null;
  content: string;
};

/** Previews for a bundle's entries, in order, sharing one character budget across the bundle. */
export function bundleDiffPreviews(entries: readonly PreviewEntry[]): ApprovalDiffPreview[] {
  let remaining: number = APPROVAL_DETAIL_LIMITS.maxPreviewTotalChars;
  return entries.map((entry) => {
    const preview = bundleEntryPreview(entry, remaining);
    if (preview.state === 'shown') remaining -= preview.text.length;
    return preview;
  });
}

/** One entry's preview within `budget` characters; never throws, any failure is a withheld preview. */
export function bundleEntryPreview(entry: PreviewEntry, budget: number): ApprovalDiffPreview {
  try {
    if (isSecretPath(pathSegments(entry.path))) return withheld('credential_path');
    const before = entry.baseSha256 === null ? '' : entry.baseContent;
    if (before === null) return withheld('unavailable');
    if (before.includes('\0') || entry.content.includes('\0')) return withheld('binary');
    if (holdsPrivateKey(before) || holdsPrivateKey(entry.content)) return withheld('credential_content');
    const limit = Math.min(APPROVAL_DETAIL_LIMITS.maxPreviewChars, budget);
    if (limit <= 0) return withheld('budget');
    const redacted = redactSecretPatterns(unifiedHunk(before, entry.content));
    if (PRIVATE_KEY_MARKER.test(redacted)) return withheld('credential_content');
    if (redacted.length <= limit) return { state: 'shown', text: redacted, truncated: false };
    return { state: 'shown', text: cutAtLine(redacted, limit), truncated: true };
  } catch {
    return withheld('unavailable');
  }
}

/** True when a full text carries a private key in a form a hunk could show part of. */
function holdsPrivateKey(text: string): boolean {
  return PRIVATE_KEY_MARKER.test(text)
    || PUTTY_KEY_MARKER.test(text)
    || BASE64_PEM_MARKER.test(text)
    // A base64 key wrapped at a fixed width may split the marker across lines.
    || BASE64_PUTTY_MARKER.test(text)
    || BASE64_PEM_MARKER.test(text.replace(/\s+/gu, ''))
    || BASE64_PUTTY_MARKER.test(text.replace(/\s+/gu, ''))
    || (JWK_TYPE.test(text) && JWK_PRIVATE.test(text));
}

function withheld(reason: Extract<ApprovalDiffPreview, { state: 'withheld' }>['reason']): ApprovalDiffPreview {
  return { state: 'withheld', reason };
}

/** Lines of a text; a trailing newline ends the last line rather than starting an empty one. */
function linesOf(text: string): string[] {
  if (text.length === 0) return [];
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

/** One unified hunk spanning the changed region with context, or the empty string when nothing changed. */
export function unifiedHunk(before: string, after: string): string {
  const old = linesOf(before);
  const next = linesOf(after);
  let prefix = 0;
  while (prefix < old.length && prefix < next.length && old[prefix] === next[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < old.length - prefix && suffix < next.length - prefix
    && old[old.length - 1 - suffix] === next[next.length - 1 - suffix]
  ) suffix += 1;
  if (prefix === old.length && prefix === next.length) return '';
  const start = Math.max(0, prefix - CONTEXT_LINES);
  const oldEnd = Math.min(old.length, old.length - suffix + CONTEXT_LINES);
  const newEnd = Math.min(next.length, next.length - suffix + CONTEXT_LINES);
  const lines: string[] = [];
  for (let index = start; index < prefix; index += 1) lines.push(` ${old[index]}`);
  for (let index = prefix; index < old.length - suffix; index += 1) lines.push(`-${old[index]}`);
  for (let index = prefix; index < next.length - suffix; index += 1) lines.push(`+${next[index]}`);
  for (let index = old.length - suffix; index < oldEnd; index += 1) lines.push(` ${old[index]}`);
  const oldCount = oldEnd - start;
  const newCount = newEnd - start;
  const header = `@@ -${oldCount === 0 ? start : start + 1},${oldCount} +${newCount === 0 ? start : start + 1},${newCount} @@`;
  return [header, ...lines].join('\n');
}

/** The longest prefix within `limit` that ends at a line boundary, or a hard cut when the first line is longer. */
function cutAtLine(text: string, limit: number): string {
  const head = text.slice(0, limit);
  const boundary = head.lastIndexOf('\n');
  const cut = boundary > 0 ? head.slice(0, boundary) : head;
  // Never leave half of a surrogate pair at the end.
  return /[\uD800-\uDBFF]$/u.test(cut) ? cut.slice(0, -1) : cut;
}
