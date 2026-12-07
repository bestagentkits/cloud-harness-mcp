import { describe, expect, it } from 'vitest';
import { APPROVAL_DETAIL_LIMITS, ApprovalDiffPreviewSchema } from '@cloud-harness/contracts';
import { bundleDiffPreviews, bundleEntryPreview, unifiedHunk } from '../src/agent-governance/bundle-diff-preview.js';

const SHA = 'a'.repeat(64);
const edit = (path: string, before: string | null, after: string, existed = true) =>
  ({ path, baseSha256: existed ? SHA : null, baseContent: before, content: after });

describe('review bundle diff previews', () => {
  it('shows one hunk around the changed region with three lines of context', () => {
    const before = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10'].join('\n') + '\n';
    const after = before.replace('5\n', 'five\n');
    expect(unifiedHunk(before, after)).toBe('@@ -2,7 +2,7 @@\n 2\n 3\n 4\n-5\n+five\n 6\n 7\n 8');
    expect(unifiedHunk('same\n', 'same\n')).toBe('');
    expect(unifiedHunk('a\nb\n', 'a\n')).toBe('@@ -1,2 +1,1 @@\n a\n-b');
  });

  it('redacts credential-shaped text across the whole diff before cutting it', () => {
    const token = `ghp_${'x'.repeat(36)}`;
    const preview = bundleEntryPreview(edit('src/config.ts', '', `const value = 1;\nconst auth = "Bearer ${token}";\napi_key = "${token}"\n`, false), 10_000);
    expect(ApprovalDiffPreviewSchema.parse(preview)).toMatchObject({ state: 'shown', truncated: false });
    expect(JSON.stringify(preview)).not.toContain(token);
    expect(JSON.stringify(preview)).toContain('[REDACTED]');
  });

  it('cuts a long diff at a line boundary within the bound and says so', () => {
    const after = Array.from({ length: 2_000 }, (_, index) => `line ${index} ghp_${'y'.repeat(36)}`).join('\n');
    const preview = bundleEntryPreview(edit('src/big.ts', '', after, false), 100_000);
    expect(preview.state).toBe('shown');
    if (preview.state !== 'shown') return;
    expect(preview.truncated).toBe(true);
    expect(preview.text.length).toBeLessThanOrEqual(APPROVAL_DETAIL_LIMITS.maxPreviewChars);
    expect(preview.text).not.toMatch(/ghp_y/u);
    expect(preview.text.split('\n').at(-1)).toMatch(/^\+line \d+ \[REDACTED\]$/u);
  });

  it('withholds credential paths, unclosed private keys, binary content and unknown bases', () => {
    expect(bundleEntryPreview(edit('.env', 'A=1\n', 'A=2\n'), 10_000)).toEqual({ state: 'withheld', reason: 'credential_path' });
    expect(bundleEntryPreview(edit('deploy/id_rsa', '', 'x\n', false), 10_000)).toEqual({ state: 'withheld', reason: 'credential_path' });
    const unclosed = `-----BEGIN RSA PRIVATE KEY-----\n${'A'.repeat(5_000)}\n-----END RSA PRIVATE KEY-----\n`;
    expect(bundleEntryPreview(edit('src/fixture.txt', '', unclosed, false), 10_000)).toEqual({ state: 'withheld', reason: 'credential_content' });
    expect(bundleEntryPreview(edit('src/a.bin', 'x', 'y\u0000z'), 10_000)).toEqual({ state: 'withheld', reason: 'binary' });
    expect(bundleEntryPreview(edit('src/huge.ts', null, 'x\n'), 10_000)).toEqual({ state: 'withheld', reason: 'unavailable' });
  });

  it('withholds an edit inside a private key even when the hunk holds only key body lines', () => {
    const body = Array.from({ length: 20 }, (_, index) => `MIIEvQIBADANBgkqhkiG9w0BAQEFAASC${String(index).padStart(4, '0')}abcdefghijklmnop`);
    const key = (lines: string[]) => ['settings:', '  tls_key: |', '    -----BEGIN PRIVATE KEY-----', ...lines.map((line) => `    ${line}`), '    -----END PRIVATE KEY-----', 'port: 8080', ''].join('\n');
    const changed = body.map((line, index) => (index === 10 ? line.replace('abc', 'XYZ') : line));
    const preview = bundleEntryPreview(edit('config/app.yaml', key(body), key(changed)), 10_000);
    expect(preview).toEqual({ state: 'withheld', reason: 'credential_content' });
    expect(JSON.stringify(preview)).not.toContain('MIIEvQ');
    // Either side is enough: a key the edit removes or adds, an END line alone, or a PGP block.
    expect(bundleEntryPreview(edit('config/app.yaml', key(body), 'port: 8080\n'), 10_000)).toEqual({ state: 'withheld', reason: 'credential_content' });
    expect(bundleEntryPreview(edit('notes.txt', 'a\n', 'a\nabc\n-----END RSA PRIVATE KEY-----\n'), 10_000)).toEqual({ state: 'withheld', reason: 'credential_content' });
    expect(bundleEntryPreview(edit('notes.txt', '', '-----BEGIN PGP PRIVATE KEY BLOCK-----\nabc\n', false), 10_000)).toEqual({ state: 'withheld', reason: 'credential_content' });
    expect(bundleEntryPreview(edit('notes.txt', 'a\n', 'b\n'), 10_000)).toMatchObject({ state: 'shown' });
  });

  it('withholds a base64-encoded PEM under any field name, at every byte alignment', () => {
    const pem = ['-----BEGIN RSA PRIVATE KEY-----', ...Array.from({ length: 40 }, (_, index) => `MIIEowIBAAKCAQEA${String(index).padStart(4, '0')}${'q'.repeat(40)}`), '-----END RSA PRIVATE KEY-----', ''].join('\n');
    const b64 = Buffer.from(pem).toString('base64');
    expect(b64.length).toBeGreaterThan(2_000);
    const secret = (field: string, value: string) => ['apiVersion: v1', 'kind: Secret', 'type: kubernetes.io/tls', 'data:', `  ${field}: ${value}`, '  tls.crt: Zm9v', ''].join('\n');
    for (const field of ['tls.key', 'server.pem', 'blob']) {
      const preview = bundleEntryPreview(edit('deploy/secret.yaml', '', secret(field, b64), false), 10_000);
      expect(preview).toEqual({ state: 'withheld', reason: 'credential_content' });
    }
    // The same key as an edit of the value's middle, and shifted by one and two bytes.
    const changed = `${b64.slice(0, 1_000)}AAAA${b64.slice(1_004)}`;
    expect(bundleEntryPreview(edit('deploy/secret.yaml', secret('server.pem', b64), secret('server.pem', changed)), 10_000)).toEqual({ state: 'withheld', reason: 'credential_content' });
    for (const shift of ['x', 'xy']) {
      const shifted = Buffer.from(`${shift}${pem}`).toString('base64');
      expect(bundleEntryPreview(edit('notes.txt', '', `blob: ${shifted}\n`, false), 10_000)).toEqual({ state: 'withheld', reason: 'credential_content' });
    }
  });

  it('withholds RFC 4716 and JWK private keys', () => {
    const ssh2 = '---- BEGIN SSH2 ENCRYPTED PRIVATE KEY ----\nComment: "k"\nP2/56wAAAi4AAAA3aWYtbW9kbn\n---- END SSH2 ENCRYPTED PRIVATE KEY ----\n';
    expect(bundleEntryPreview(edit('notes.txt', '', ssh2, false), 10_000)).toEqual({ state: 'withheld', reason: 'credential_content' });
    const jwk = '{\n  "kty": "EC",\n  "crv": "P-256",\n  "x": "f83OJ3D2xF1Bg8vub9tLe1gHMzV76e8Tus9uPHvRVEU",\n  "d": "jpsQnnGQmL-YBIffH1136cspYG6-0iY7X1fCE9-E9LI"\n}\n';
    expect(bundleEntryPreview(edit('keys/signing.json', '', jwk, false), 10_000)).toEqual({ state: 'withheld', reason: 'credential_content' });
    const publicJwk = jwk.replace(/,\n {2}"d": "[^"]*"/u, '');
    expect(bundleEntryPreview(edit('keys/signing.json', '', publicJwk, false), 10_000)).toMatchObject({ state: 'shown' });
  });

  it('withholds a private JWK written as an escaped JSON string or as YAML', () => {
    const escaped = 'const jwk = "{\\"kty\\":\\"EC\\",\\"crv\\":\\"P-256\\",\\"d\\":\\"jpsQnnGQmL-YBIffH1136cspYG6\\"}";\n';
    expect(bundleEntryPreview(edit('src/keys.ts', '', escaped, false), 10_000)).toEqual({ state: 'withheld', reason: 'credential_content' });
    const yaml = 'signing:\n  kty: EC\n  crv: P-256\n  x: f83OJ3D2xF1Bg8vub9tLe1gHMzV76e8Tus9uPHvRVEU\n  d: jpsQnnGQmL-YBIffH1136cspYG6\n';
    expect(bundleEntryPreview(edit('config/app.yaml', '', yaml, false), 10_000)).toEqual({ state: 'withheld', reason: 'credential_content' });
    // Names that only end in d or kty are not members.
    expect(bundleEntryPreview(edit('config/app.yaml', '', 'mykty: 1\nid: 2\nused: 3\n', false), 10_000)).toMatchObject({ state: 'shown' });
  });

  it('withholds a base64 PEM wrapped at 76 columns after a header, wherever the wrap splits the marker', () => {
    const marker = /LS0tLS1CRUdJT|0tLS0tQkVHSU|tLS0tLUJFR0lO/u;
    const pem = ['-----BEGIN PRIVATE KEY-----', 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7', '-----END PRIVATE KEY-----', ''].join('\n');
    let split = 0;
    for (let pad = 0; pad < 80; pad += 1) {
      const bag = `Bag Attributes\n    localKeyID: ${'01 '.repeat(pad)}\nKey Attributes: <No Attributes>\n${pem}`;
      const wrapped = Buffer.from(bag).toString('base64').replace(/.{76}/gu, '$&\n');
      if (!marker.test(wrapped)) split += 1;
      expect(bundleEntryPreview(edit('deploy/bundle.txt', '', `key: |\n  ${wrapped.replace(/\n/gu, '\n  ')}\n`, false), 10_000)).toEqual({ state: 'withheld', reason: 'credential_content' });
    }
    // Some paddings put a line break inside the encoded marker, which only the joined text can match.
    expect(split).toBeGreaterThan(0);
  });

  it('redacts a long credential value whole, leaving no tail in clear', () => {
    const tail = 'TAILSECRET';
    const value = `${'Z'.repeat(3_000)}${tail}`;
    const preview = bundleEntryPreview(edit('src/settings.conf', '', `token=${value}\nname="${'Y'.repeat(2_000)}${tail}"\npassword: "${'W'.repeat(2_000)}${tail}"\n`, false), 10_000);
    expect(preview.state).toBe('shown');
    const text = preview.state === 'shown' ? preview.text : '';
    expect(text).toContain('token=[REDACTED]');
    expect(text).toContain('password=[REDACTED]');
    expect(text.match(new RegExp(tail, 'gu'))).toHaveLength(1);
    expect(text).not.toContain('Z');
    expect(text).not.toContain('W');
  });

  it('withholds PuTTY key content under any file name', () => {
    const ppk = ['PuTTY-User-Key-File-3: ssh-ed25519', 'Encryption: none', 'Comment: deploy', 'Public-Lines: 2', 'AAAAC3NzaC1lZDI1NTE5AAAAIOmvq', 'Private-Lines: 1', 'AAAAIBq2VzZXJ2ZXItc2lkZS1wcml2YXRl', 'Private-MAC: 0f3a', ''].join('\n');
    for (const path of ['notes/deploy.txt', 'config/app.yaml', 'README']) {
      expect(bundleEntryPreview(edit(path, '', ppk, false), 10_000)).toEqual({ state: 'withheld', reason: 'credential_content' });
    }
    // An edit to the private lines alone, with the header outside the hunk, is withheld too.
    const changed = ppk.replace('AAAAIBq2', 'AAAAIBz9');
    const padded = (text: string) => `${text}${Array.from({ length: 20 }, (_, index) => `line ${index}`).join('\n')}\n`;
    expect(bundleEntryPreview(edit('notes/deploy.txt', padded(ppk), padded(changed)), 10_000)).toEqual({ state: 'withheld', reason: 'credential_content' });
  });

  it('withholds a base64-encoded PuTTY key at any alignment, wrapped or not', () => {
    const ppk = 'PuTTY-User-Key-File-3: ssh-ed25519\nEncryption: none\nPrivate-Lines: 1\nAAAAIBq2\n';
    for (const lead of ['', 'a', 'ab']) {
      const encoded = Buffer.from(`${lead}${ppk}`, 'utf8').toString('base64');
      const wrapped = encoded.match(/.{1,12}/gu)!.join('\n');
      for (const value of [encoded, wrapped]) {
        expect(bundleEntryPreview(edit('config/secret.yaml', '', `key: |\n${value}\n`, false), 10_000)).toEqual({ state: 'withheld', reason: 'credential_content' });
      }
    }
  });

  it('shares one budget across the bundle and withholds entries past it', () => {
    const big = Array.from({ length: 1_000 }, (_, index) => `row ${index}`).join('\n');
    const entries = Array.from({ length: 12 }, (_, index) => edit(`src/f${index}.ts`, '', big, false));
    const previews = bundleDiffPreviews(entries);
    const total = previews.reduce((sum, preview) => sum + (preview.state === 'shown' ? preview.text.length : 0), 0);
    expect(total).toBeLessThanOrEqual(APPROVAL_DETAIL_LIMITS.maxPreviewTotalChars);
    expect(previews.at(-1)).toEqual({ state: 'withheld', reason: 'budget' });
    for (const preview of previews) ApprovalDiffPreviewSchema.parse(preview);
  });
});
