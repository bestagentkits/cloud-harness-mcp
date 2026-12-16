import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ManagedCliRuntimeManifestSchema, isManagedCliVersionSupported, type ManagedCliRuntimeEntry } from '@cloud-harness/contracts';
import { ManagedCliVersionRefusedError, assertManagedCliVersionSupported } from '../src/managed-cli-version-gate.js';

const readJson = (relative: string): unknown => JSON.parse(readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8'));
const manifest = ManagedCliRuntimeManifestSchema.parse(readJson('../managed-cli-runtimes.json'));
const runtime = (id: ManagedCliRuntimeEntry['id']): ManagedCliRuntimeEntry => {
  const entry = manifest.runtimes.find((candidate) => candidate.id === id);
  if (!entry) throw new Error(`manifest has no ${id} entry`);
  return entry;
};

const refusal = (entry: ManagedCliRuntimeEntry, output: string): ManagedCliVersionRefusedError => {
  try {
    assertManagedCliVersionSupported(entry, output);
  } catch (error) {
    if (error instanceof ManagedCliVersionRefusedError) return error;
    throw error;
  }
  throw new Error(`expected ${JSON.stringify(output)} to be refused`);
};

describe('managed CLI version gate', () => {
  const entry: ManagedCliRuntimeEntry = { ...runtime('codex'), supportedVersions: { min: '1.2.0', maxExclusive: '1.3.0' } };

  it('accepts the --version output formats of both CLIs inside their ranges', () => {
    expect(assertManagedCliVersionSupported({ ...runtime('codex'), supportedVersions: { min: '0.178.0', maxExclusive: '0.179.0' } }, 'codex-cli 0.178.0\n')).toBe('0.178.0');
    expect(assertManagedCliVersionSupported({ ...runtime('claude-code'), supportedVersions: { min: '2.1.348', maxExclusive: '2.2.0' } }, '2.1.348 (Claude Code)\n')).toBe('2.1.348');
  });

  it('accepts the inclusive minimum and refuses the exclusive maximum and older versions', () => {
    expect(assertManagedCliVersionSupported(entry, 'codex-cli 1.2.0')).toBe('1.2.0');
    expect(assertManagedCliVersionSupported(entry, 'codex-cli 1.2.99')).toBe('1.2.99');
    expect(refusal(entry, 'codex-cli 1.3.0')).toMatchObject({ runtimeId: 'codex', reportedVersion: '1.3.0' });
    expect(refusal(entry, 'codex-cli 1.1.9').message).toContain('outside the supported range >=1.2.0 <1.3.0');
  });

  it('refuses output without exactly one exact release version', () => {
    for (const output of ['', 'codex-cli', 'codex-cli 1.2.0-alpha.1', 'codex-cli 1.2.0+build', 'codex-cli v1.2.0', 'codex-cli 1.2', 'codex-cli 1.2.0 (node 1.2.1)']) {
      expect(refusal(entry, output).reportedVersion, output).toBeUndefined();
    }
  });
});

describe('pinned managed CLI distribution lockfile', () => {
  const lock = readJson('../../../docker/managed-cli-runtimes/package-lock.json') as { packages: Record<string, { version?: string; integrity?: string; resolved?: string }> };
  const pins = (readJson('../../../docker/managed-cli-runtimes/package.json') as { dependencies: Record<string, string> }).dependencies;

  it('pins exactly the official package of every manifest runtime, inside its supported range', () => {
    expect(Object.keys(pins).sort()).toEqual(manifest.runtimes.map((entry) => entry.package.name).sort());
    for (const entry of manifest.runtimes) {
      const locked = lock.packages[`node_modules/${entry.package.name}`];
      expect(pins[entry.package.name], entry.id).toBe(locked?.version);
      expect(isManagedCliVersionSupported(entry.supportedVersions, locked?.version ?? ''), entry.id).toBe(true);
    }
  });

  it('records a registry tarball and sha512 integrity hash for every locked package', () => {
    const packages = Object.entries(lock.packages).filter(([path]) => path !== '');
    expect(packages.length).toBeGreaterThan(0);
    for (const [path, locked] of packages) {
      expect(locked.integrity, path).toMatch(/^sha512-[A-Za-z0-9+/]+=*$/);
      expect(locked.resolved, path).toMatch(/^https:\/\/registry\.npmjs\.org\/@(openai|anthropic-ai)\//);
    }
  });
});
