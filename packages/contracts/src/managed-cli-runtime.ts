import { z } from 'zod';

/**
 * Official coding CLIs the runner may run as managed agent runtimes (ADR 0015).
 *
 * Each id is also a public `AgentRuntimeKindSchema` kind: it joined that enum together with its
 * registered engine adapter and a default-off instance flag. A future managed CLI is added here
 * first and joins the public kinds only in the change that registers its adapter.
 */
export const ManagedCliRuntimeIdSchema = z.enum(['codex', 'claude-code']);
export type ManagedCliRuntimeId = z.infer<typeof ManagedCliRuntimeIdSchema>;

/** The manifest format version; a breaking change to the manifest shape adds a new version. */
export const MANAGED_CLI_RUNTIME_MANIFEST_VERSION = 1 as const;

const SEMVER_PATTERN = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;

/** A release version `MAJOR.MINOR.PATCH`. Prereleases and build metadata are not pinnable. */
export const ManagedCliVersionSchema = z.string().regex(SEMVER_PATTERN, 'expected an exact MAJOR.MINOR.PATCH release version');

/** Orders two versions accepted by `ManagedCliVersionSchema`; negative when `a` is older. */
export function compareManagedCliVersions(a: string, b: string): number {
  const left = parseVersion(a);
  const right = parseVersion(b);
  for (let index = 0; index < 3; index += 1) {
    const delta = left[index]! - right[index]!;
    if (delta !== 0) return delta;
  }
  return 0;
}

function parseVersion(version: string): [number, number, number] {
  const match = SEMVER_PATTERN.exec(version);
  if (!match) throw new TypeError(`not an exact release version: ${version}`);
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** Supported CLI versions: `min` inclusive, `maxExclusive` exclusive. */
export const ManagedCliVersionRangeSchema = z.strictObject({
  min: ManagedCliVersionSchema,
  maxExclusive: ManagedCliVersionSchema
}).refine((range) => !SEMVER_PATTERN.test(range.min) || !SEMVER_PATTERN.test(range.maxExclusive) || compareManagedCliVersions(range.min, range.maxExclusive) < 0, {
  message: 'min must be older than maxExclusive',
  path: ['maxExclusive']
});
export type ManagedCliVersionRange = z.infer<typeof ManagedCliVersionRangeSchema>;

/**
 * Upstream authentication methods an adapter can drive; enabling each one is a separate gate.
 * `api-key` stays runner-side behind the Model Gateway and never enters an agent container.
 * `cli-login` and `long-lived-token` (a token a CLI derives from a subscription login) are the
 * native-login owner opt-in exception of ADR 0015 decision 6b: off by default, and readable only
 * inside the agent container of that connection's own session.
 */
export const ManagedCliAuthMethodSchema = z.enum(['api-key', 'cli-login', 'long-lived-token']);
export type ManagedCliAuthMethod = z.infer<typeof ManagedCliAuthMethodSchema>;

/** How a run is driven. Only bounded noninteractive runs are in scope for the first adapters. */
export const ManagedCliExecutionModeSchema = z.enum(['noninteractive']);
export type ManagedCliExecutionMode = z.infer<typeof ManagedCliExecutionModeSchema>;

/**
 * Where the CLI executable comes from. The first distribution model pins the exact versions into
 * the trusted agent image at build time (ADR 0015 decision 5): the CLI runs in the agent container
 * of its session and never in a workspace executor.
 */
export const ManagedCliDistributionSchema = z.enum(['agent-image']);
export type ManagedCliDistribution = z.infer<typeof ManagedCliDistributionSchema>;

/** The official npm package and command of each managed runtime; the manifest cannot name another. */
export const MANAGED_CLI_OFFICIAL_SOURCES: Readonly<Record<ManagedCliRuntimeId, { readonly packageName: string; readonly command: string }>> = Object.freeze({
  codex: Object.freeze({ packageName: '@openai/codex', command: 'codex' }),
  'claude-code': Object.freeze({ packageName: '@anthropic-ai/claude-code', command: 'claude' })
});

const NPM_PACKAGE_PATTERN = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const COMMAND_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

/** What an adapter revision supports. Unknown or unsupported is `false`, never assumed. */
export const ManagedCliCapabilitiesSchema = z.strictObject({
  authMethods: z.array(ManagedCliAuthMethodSchema).min(1).max(3)
    .refine((methods) => new Set(methods).size === methods.length, 'auth methods must be unique'),
  executionModes: z.array(ManagedCliExecutionModeSchema).min(1).max(1),
  machineReadableEvents: z.boolean(),
  cancellation: z.boolean(),
  sessionResume: z.boolean()
});
export type ManagedCliCapabilities = z.infer<typeof ManagedCliCapabilitiesSchema>;

/**
 * Whether the pinned range was exercised end to end with owner-stored credentials. An entry stays
 * `unverified` until an owner-authorized smoke test ran, and an unverified entry can never be on
 * by default.
 */
export const ManagedCliVerificationSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('unverified') }),
  z.strictObject({ status: z.literal('smoke-tested'), verifiedAt: z.iso.date(), cliVersion: ManagedCliVersionSchema })
]);
export type ManagedCliVerification = z.infer<typeof ManagedCliVerificationSchema>;

/** One managed CLI runtime: which official CLI, which versions, and what its adapter revision supports. */
export const ManagedCliRuntimeEntrySchema = z.strictObject({
  id: ManagedCliRuntimeIdSchema,
  displayName: z.string().trim().min(1).max(64),
  command: z.string().regex(COMMAND_PATTERN),
  package: z.strictObject({
    registry: z.literal('npm'),
    name: z.string().max(214).regex(NPM_PACKAGE_PATTERN)
  }),
  distribution: ManagedCliDistributionSchema,
  supportedVersions: ManagedCliVersionRangeSchema,
  /** The revision of this CLI's adapter; bumped whenever its flags, parser, or event mapping change. */
  adapterRevision: z.number().int().min(1).max(1_000_000),
  /** The engine port version (`AGENT_RUNTIME_ADAPTER_VERSION` in the runner) the adapter implements. */
  agentRuntimePortVersion: z.number().int().min(1).max(1_000),
  capabilities: ManagedCliCapabilitiesSchema,
  /** Managed CLI runtimes are opt-in per instance; the manifest can never turn one on. */
  enabledByDefault: z.literal(false),
  verification: ManagedCliVerificationSchema
}).superRefine((entry, context) => {
  const official = MANAGED_CLI_OFFICIAL_SOURCES[entry.id];
  if (entry.package.name !== official.packageName) {
    context.addIssue({ code: 'custom', path: ['package', 'name'], message: `runtime ${entry.id} must use the official package ${official.packageName}` });
  }
  if (entry.command !== official.command) {
    context.addIssue({ code: 'custom', path: ['command'], message: `runtime ${entry.id} must use the official command ${official.command}` });
  }
  if (entry.verification.status === 'smoke-tested') {
    const { cliVersion } = entry.verification;
    if (!isManagedCliVersionSupported(entry.supportedVersions, cliVersion)) {
      context.addIssue({ code: 'custom', path: ['verification', 'cliVersion'], message: 'the smoke-tested version must be inside supportedVersions' });
    }
  }
});
export type ManagedCliRuntimeEntry = z.infer<typeof ManagedCliRuntimeEntrySchema>;

/** The checked-in compatibility manifest: exactly one entry per managed CLI runtime id. */
export const ManagedCliRuntimeManifestSchema = z.strictObject({
  manifestVersion: z.literal(MANAGED_CLI_RUNTIME_MANIFEST_VERSION),
  runtimes: z.array(ManagedCliRuntimeEntrySchema).max(ManagedCliRuntimeIdSchema.options.length)
}).superRefine((manifest, context) => {
  const seen = new Set<string>();
  const commands = new Set<string>();
  manifest.runtimes.forEach((entry, index) => {
    if (seen.has(entry.id)) context.addIssue({ code: 'custom', path: ['runtimes', index, 'id'], message: `runtime ${entry.id} is listed twice` });
    if (commands.has(entry.command)) context.addIssue({ code: 'custom', path: ['runtimes', index, 'command'], message: `command ${entry.command} is listed twice` });
    seen.add(entry.id);
    commands.add(entry.command);
  });
  for (const id of ManagedCliRuntimeIdSchema.options) {
    if (!seen.has(id)) context.addIssue({ code: 'custom', path: ['runtimes'], message: `runtime ${id} has no manifest entry` });
  }
});
export type ManagedCliRuntimeManifest = z.infer<typeof ManagedCliRuntimeManifestSchema>;

/**
 * The compatibility gate: whether an installed CLI version is one the adapter revision supports.
 * A malformed version is unsupported, so a caller refuses to launch instead of guessing.
 */
export function isManagedCliVersionSupported(range: ManagedCliVersionRange, version: string): boolean {
  if (!ManagedCliVersionSchema.safeParse(version).success) return false;
  return compareManagedCliVersions(range.min, version) <= 0 && compareManagedCliVersions(version, range.maxExclusive) < 0;
}

const REPORTED_VERSION_PATTERN = /(?<![\w.-])(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})(?![\w.+-])/g;

/**
 * Extracts the release version from a CLI's `--version` output, for example `codex-cli 0.178.0`
 * or `2.1.348 (Claude Code)`. Returns undefined unless exactly one exact release version appears,
 * so prerelease builds and ambiguous output are refused instead of guessed.
 */
export function parseManagedCliReportedVersion(output: string): string | undefined {
  const versions = new Set(Array.from(output.slice(0, 4096).matchAll(REPORTED_VERSION_PATTERN), (match) => match[0]));
  return versions.size === 1 ? [...versions][0] : undefined;
}
