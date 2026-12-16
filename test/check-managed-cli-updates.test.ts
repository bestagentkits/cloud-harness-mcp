import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MANIFEST_PATH,
  PACKAGE_PATH,
  applyUpdates,
  checkUpdates,
  classify,
  compareVersions,
  fetchLatest,
  nextMinorBound,
  parseStrictVersion,
  readPins,
  renderIssueBody
} from '../scripts/check-managed-cli-updates.mjs';

const repositoryRoot = resolve(import.meta.dirname, '..');
const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const path of temporaryDirectories.splice(0)) rmSync(path, { recursive: true, force: true });
});

/** A copy of the real pins and manifest, so the test tracks the checked-in shape. */
function fixtureRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'managed-cli-updates-'));
  temporaryDirectories.push(root);
  for (const path of [PACKAGE_PATH, MANIFEST_PATH]) {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), readFileSync(join(repositoryRoot, path)));
  }
  return root;
}

function registry(latest: Record<string, unknown>, status = 200): typeof fetch {
  return (async (url: string | URL | Request) => {
    const name = decodeURIComponent(String(url).split('/-/package/')[1]!.replace('/dist-tags', ''));
    return new Response(JSON.stringify({ latest: latest[name] }), { status });
  }) as typeof fetch;
}

function changedLines(before: string, after: string): number {
  const a = before.split('\n');
  const b = after.split('\n');
  expect(b).toHaveLength(a.length);
  return a.filter((line, index) => line !== b[index]).length;
}

const pin = { id: 'codex', name: '@openai/codex', pinned: '0.178.0', range: { min: '0.178.0', maxExclusive: '0.179.0' } };

describe('managed CLI upstream watcher', () => {
  it('accepts only strict release versions', () => {
    expect(parseStrictVersion('1.2.3')).toEqual([1, 2, 3]);
    for (const value of ['0.180.0-alpha.2', '^1.2.3', '01.2.3', '1.2', undefined, 7]) expect(parseStrictVersion(value)).toBeUndefined();
    expect(compareVersions('0.10.0', '0.9.9')).toBeGreaterThan(0);
    expect(nextMinorBound('2.1.350')).toBe('2.2.0');
  });

  it('ignores a lagging, equal or prerelease latest tag', () => {
    for (const latest of ['0.177.9', '0.178.0', '0.180.0-alpha.2']) expect(classify(pin, latest).kind).toBe('current');
  });

  it('proposes a pin bump inside the range and a widened range outside it', () => {
    expect(classify(pin, '0.178.4')).toMatchObject({ kind: 'pin-bump', proposedRange: pin.range });
    expect(classify(pin, '0.179.1')).toMatchObject({ kind: 'range-change', proposedRange: { min: '0.179.1', maxExclusive: '0.180.0' } });
  });

  it('admits only the tested release line across multi-minor and major jumps', () => {
    expect(classify(pin, '0.183.2')).toMatchObject({ kind: 'range-change', proposedRange: { min: '0.183.2', maxExclusive: '0.184.0' } });
    expect(classify(pin, '1.0.0')).toMatchObject({ kind: 'range-change', proposedRange: { min: '1.0.0', maxExclusive: '1.1.0' } });
    const claude = { ...pin, pinned: '2.1.348', range: { min: '2.1.348', maxExclusive: '2.2.0' } };
    expect(classify(claude, '3.0.1')).toMatchObject({ kind: 'range-change', proposedRange: { min: '3.0.1', maxExclusive: '3.1.0' } });
  });

  it('reads the checked-in pins and refuses a non-exact pin', () => {
    const root = fixtureRoot();
    expect(readPins(root).map((entry) => entry.name).sort()).toEqual(['@anthropic-ai/claude-code', '@openai/codex']);
    const packagePath = join(root, PACKAGE_PATH);
    const packageJson = JSON.parse(readFileSync(packagePath, 'utf8'));
    packageJson.dependencies['@openai/codex'] = '^0.178.0';
    writeFileSync(packagePath, JSON.stringify(packageJson));
    expect(() => readPins(root)).toThrow(/exact version/u);
  });

  it('treats registry output as untrusted', async () => {
    await expect(fetchLatest('@openai/codex', registry({ '@openai/codex': '1.0.0; rm -rf /' }))).rejects.toThrow(/no strict latest/u);
    await expect(fetchLatest('@openai/codex', registry({}, 503))).rejects.toThrow(/503/u);
    await expect(fetchLatest('../evil', registry({}))).rejects.toThrow(/unexpected package name/u);
  });

  it('applies proposals to the pins and manifest and renders the tracking issue', async () => {
    const root = fixtureRoot();
    const pins = readPins(root);
    const codex = pins.find((entry) => entry.id === 'codex')!;
    const claude = pins.find((entry) => entry.id === 'claude-code')!;
    const findings = await checkUpdates(root, registry({ [codex.name]: nextMinorBound(codex.pinned), [claude.name]: claude.pinned }));
    expect(findings.map((finding) => finding.kind)).toEqual(['range-change', 'current']);

    const body = renderIssueBody(findings);
    expect(body).toContain(`| \`${codex.name}\` | ${codex.pinned} | ${nextMinorBound(codex.pinned)} |`);
    expect(body).toContain('Nothing is promoted automatically');

    const manifestBefore = readFileSync(join(root, MANIFEST_PATH), 'utf8');
    const packageBefore = readFileSync(join(root, PACKAGE_PATH), 'utf8');
    expect(applyUpdates(root, findings)).toHaveLength(1);
    const manifestAfter = readFileSync(join(root, MANIFEST_PATH), 'utf8');
    expect(changedLines(manifestBefore, manifestAfter)).toBe(1);
    expect(changedLines(packageBefore, readFileSync(join(root, PACKAGE_PATH), 'utf8'))).toBe(1);
    const packageJson = JSON.parse(readFileSync(join(root, PACKAGE_PATH), 'utf8'));
    const manifest = JSON.parse(manifestAfter);
    expect(packageJson.dependencies[codex.name]).toBe(nextMinorBound(codex.pinned));
    expect(packageJson.dependencies[claude.name]).toBe(claude.pinned);
    const codexEntry = manifest.runtimes.find((entry: { id: string }) => entry.id === 'codex');
    expect(codexEntry.supportedVersions).toEqual({ min: nextMinorBound(codex.pinned), maxExclusive: nextMinorBound(nextMinorBound(codex.pinned)) });
    expect(codexEntry.verification).toEqual({ status: 'unverified' });
  });

  it('leaves the manifest bytes untouched for a pin bump inside the range', async () => {
    const root = fixtureRoot();
    const claude = readPins(root).find((entry) => entry.id === 'claude-code')!;
    const parts = claude.pinned.split('.').map(Number);
    const newer = `${parts[0]}.${parts[1]}.${parts[2]! + 1}`;
    const manifestBefore = readFileSync(join(root, MANIFEST_PATH), 'utf8');
    const findings = await checkUpdates(root, registry({ '@openai/codex': '0.0.1', [claude.name]: newer }));
    expect(findings.map((finding) => finding.kind)).toEqual(['current', 'pin-bump']);
    applyUpdates(root, findings);
    expect(readFileSync(join(root, MANIFEST_PATH), 'utf8')).toBe(manifestBefore);
    expect(JSON.parse(readFileSync(join(root, PACKAGE_PATH), 'utf8')).dependencies[claude.name]).toBe(newer);
  });
});
