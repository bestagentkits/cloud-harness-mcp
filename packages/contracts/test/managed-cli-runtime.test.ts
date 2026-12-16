import { describe, expect, it } from 'vitest';
import {
  AgentRuntimeKindSchema,
  MANAGED_CLI_OFFICIAL_SOURCES,
  ManagedCliRuntimeEntrySchema,
  ManagedCliRuntimeIdSchema,
  ManagedCliRuntimeManifestSchema,
  ManagedCliVersionRangeSchema,
  compareManagedCliVersions,
  isManagedCliVersionSupported,
  parseManagedCliReportedVersion,
  type ManagedCliRuntimeEntry
} from '../src/index.js';

const entry = (overrides: Partial<ManagedCliRuntimeEntry> = {}): ManagedCliRuntimeEntry => ({
  id: 'codex',
  displayName: 'Codex CLI',
  command: 'codex',
  package: { registry: 'npm', name: '@openai/codex' },
  distribution: 'agent-image',
  supportedVersions: { min: '1.2.0', maxExclusive: '1.3.0' },
  adapterRevision: 1,
  agentRuntimePortVersion: 1,
  capabilities: { authMethods: ['api-key'], executionModes: ['noninteractive'], machineReadableEvents: true, cancellation: true, sessionResume: false },
  enabledByDefault: false,
  verification: { status: 'unverified' },
  ...overrides
});

const manifest = (runtimes: ManagedCliRuntimeEntry[]) => ({ manifestVersion: 1, runtimes });
const both = () => [entry(), entry({ id: 'claude-code', command: 'claude', package: { registry: 'npm', name: '@anthropic-ai/claude-code' } })];

describe('managed CLI runtime contracts', () => {
  it('makes every managed CLI id a public agent runtime kind once its adapter is registered', () => {
    for (const id of ManagedCliRuntimeIdSchema.options) {
      expect(AgentRuntimeKindSchema.safeParse(id).success).toBe(true);
    }
  });

  it('orders exact release versions numerically', () => {
    expect(compareManagedCliVersions('1.10.0', '1.9.9')).toBeGreaterThan(0);
    expect(compareManagedCliVersions('0.9.0', '0.10.0')).toBeLessThan(0);
    expect(compareManagedCliVersions('2.0.0', '2.0.0')).toBe(0);
    expect(() => compareManagedCliVersions('latest', '1.0.0')).toThrow(TypeError);
  });

  it('gates versions on a half-open range and refuses malformed versions', () => {
    const range = { min: '1.2.0', maxExclusive: '1.3.0' };
    expect(isManagedCliVersionSupported(range, '1.2.0')).toBe(true);
    expect(isManagedCliVersionSupported(range, '1.2.99')).toBe(true);
    expect(isManagedCliVersionSupported(range, '1.3.0')).toBe(false);
    expect(isManagedCliVersionSupported(range, '1.1.9')).toBe(false);
    for (const version of ['latest', '1.2', '1.2.0-beta.1', 'v1.2.0', '01.2.0', '']) {
      expect(isManagedCliVersionSupported(range, version)).toBe(false);
    }
  });

  it('rejects an empty or inverted version range', () => {
    expect(ManagedCliVersionRangeSchema.safeParse({ min: '1.3.0', maxExclusive: '1.3.0' }).success).toBe(false);
    expect(ManagedCliVersionRangeSchema.safeParse({ min: '2.0.0', maxExclusive: '1.0.0' }).success).toBe(false);
    expect(ManagedCliVersionRangeSchema.safeParse({ min: '1.0.0', maxExclusive: 'latest' }).success).toBe(false);
    expect(ManagedCliVersionRangeSchema.safeParse({ min: '1.0.0-beta.1', maxExclusive: '2.0.0' }).success).toBe(false);
    expect(ManagedCliVersionRangeSchema.safeParse({ min: '1.0.0', maxExclusive: '2.0.0+build' }).success).toBe(false);
  });

  it('accepts a well-formed entry and refuses one that is on by default', () => {
    expect(ManagedCliRuntimeEntrySchema.safeParse(entry()).success).toBe(true);
    expect(ManagedCliRuntimeEntrySchema.safeParse({ ...entry(), enabledByDefault: true }).success).toBe(false);
  });

  it('refuses unknown fields, unknown auth methods, duplicate auth methods and installer URLs', () => {
    expect(ManagedCliRuntimeEntrySchema.safeParse({ ...entry(), installScript: 'https://example.com/install.sh' }).success).toBe(false);
    expect(ManagedCliRuntimeEntrySchema.safeParse(entry({ package: { registry: 'npm', name: 'https://example.com/x.tgz' } })).success).toBe(false);
    const capabilities = entry().capabilities;
    expect(ManagedCliRuntimeEntrySchema.safeParse({ ...entry(), capabilities: { ...capabilities, authMethods: ['cookie'] } }).success).toBe(false);
    expect(ManagedCliRuntimeEntrySchema.safeParse(entry({ capabilities: { ...capabilities, authMethods: ['api-key', 'api-key'] } })).success).toBe(false);
    expect(ManagedCliRuntimeEntrySchema.safeParse({ ...entry(), capabilities: { ...capabilities, executionModes: ['interactive'] } }).success).toBe(false);
  });

  it('requires a smoke-tested version inside the supported range', () => {
    expect(ManagedCliRuntimeEntrySchema.safeParse(entry({ verification: { status: 'smoke-tested', verifiedAt: '2026-12-16', cliVersion: '1.2.5' } })).success).toBe(true);
    expect(ManagedCliRuntimeEntrySchema.safeParse(entry({ verification: { status: 'smoke-tested', verifiedAt: '2026-12-16', cliVersion: '1.3.0' } })).success).toBe(false);
    expect(ManagedCliRuntimeEntrySchema.safeParse({ ...entry(), verification: { status: 'smoke-tested', cliVersion: '1.2.5' } }).success).toBe(false);
    for (const cliVersion of ['1.2', '1.2.5-rc.1', 'latest', 'v1.2.5']) {
      expect(ManagedCliRuntimeEntrySchema.safeParse({ ...entry(), verification: { status: 'smoke-tested', verifiedAt: '2026-12-16', cliVersion } }).success).toBe(false);
    }
    expect(ManagedCliRuntimeEntrySchema.safeParse({ ...entry(), verification: { status: 'smoke-tested', verifiedAt: 'yesterday', cliVersion: '1.2.5' } }).success).toBe(false);
  });

  it('ties each runtime id to its official package and command', () => {
    expect(ManagedCliRuntimeEntrySchema.safeParse(entry({ package: { registry: 'npm', name: 'some-other-pkg' } })).success).toBe(false);
    expect(ManagedCliRuntimeEntrySchema.safeParse(entry({ command: 'claude' })).success).toBe(false);
    expect(ManagedCliRuntimeEntrySchema.safeParse(entry({ id: 'claude-code' })).success).toBe(false);
    for (const id of ManagedCliRuntimeIdSchema.options) {
      expect(MANAGED_CLI_OFFICIAL_SOURCES[id]).toBeDefined();
    }
  });

  it('requires exactly one entry per runtime id with distinct commands', () => {
    expect(ManagedCliRuntimeManifestSchema.safeParse(manifest(both())).success).toBe(true);
    expect(ManagedCliRuntimeManifestSchema.safeParse(manifest([entry()])).success).toBe(false);
    expect(ManagedCliRuntimeManifestSchema.safeParse(manifest([entry(), entry()])).success).toBe(false);
    const [codex, claude] = both();
    expect(ManagedCliRuntimeManifestSchema.safeParse(manifest([codex!, { ...claude!, command: 'codex' }])).success).toBe(false);
    expect(ManagedCliRuntimeManifestSchema.safeParse({ manifestVersion: 2, runtimes: both() }).success).toBe(false);
  });

  it('extracts a single exact release version from --version output', () => {
    expect(parseManagedCliReportedVersion('codex-cli 0.178.0\n')).toBe('0.178.0');
    expect(parseManagedCliReportedVersion('2.1.348 (Claude Code)')).toBe('2.1.348');
    for (const output of ['', 'latest', '1.2', '1.2.0-beta.1', '1.2.0+build', 'v1.2.0', '1.2.0.4', '1.2.0 and 1.3.0']) {
      expect(parseManagedCliReportedVersion(output), output).toBeUndefined();
    }
  });
});
