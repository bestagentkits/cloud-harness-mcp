import { z } from 'zod';
import type { ImplementedDecisionPurpose } from './decision-plane.js';

/**
 * Deployment capability profiles (`CLOUD_HARNESS_PROFILE`). A profile is only a bundle of defaults
 * for existing feature flags: it never adds a setting of its own, never changes a security default
 * (network profile, egress attestation, CSP, CSRF/Origin checks), and an environment variable the
 * operator set always wins over it, so `FLAG=false` stays a kill switch under every profile.
 * The schemas in `config.ts` validate the merged result, so cross-flag rules still fail closed.
 */
export const DEPLOYMENT_PROFILE_ENV = 'CLOUD_HARNESS_PROFILE';
export const DeploymentProfileSchema = z.enum(['minimal', 'standard', 'autonomous']);
export type DeploymentProfile = z.infer<typeof DeploymentProfileSchema>;
export const DEFAULT_DEPLOYMENT_PROFILE: DeploymentProfile = 'minimal';

type ProfileFlag = {
  readonly name: string;
  readonly value: string;
  /**
   * Flags that must be effectively on for the profile to default this one on. A profile never
   * creates a cross-flag violation out of an operator's explicit kill switch: with
   * `AUTOMATIONS_ENABLED=false`, `autonomous` leaves `AGENT_CODING_ENABLED` at its code default
   * instead of failing startup. An explicit `AGENT_CODING_ENABLED=true` is never touched, so it
   * still fails validation without its prerequisites.
   */
  readonly requires?: readonly string[];
};

const STANDARD_FLAGS: readonly ProfileFlag[] = [
  { name: 'AGENT_TRACES_ENABLED', value: 'true' },
  { name: 'NOTIFICATIONS_ENABLED', value: 'true' },
  { name: 'PACKAGES_ENABLED', value: 'true' },
  { name: 'AGENT_SESSION_PERSISTENCE_ENABLED', value: 'true' },
  { name: 'AGENT_EVENTS_V2', value: 'true' }
];

/**
 * The Decision Plane purposes the autonomous profile turns on: an explicit allowlist, so a purpose added
 * later is never enabled by an upgrade. Each listed purpose sends only data the owner already accepted
 * when they stored a TypeSafe key for these three. Every other purpose (`context-selection`,
 * `supervision`, `test-selection`, `failure-diagnosis` and any later one) sends new data and stays an
 * explicit operator opt-in in `DECISION_PLANE_PURPOSES`.
 */
export const AUTONOMOUS_DECISION_PURPOSES = ['failure-classification', 'mcp-routing', 'execution-risk'] as const satisfies readonly ImplementedDecisionPurpose[];

const AUTONOMOUS_FLAGS: readonly ProfileFlag[] = [
  ...STANDARD_FLAGS,
  { name: 'AGENT_POLICIES_ENABLED', value: 'true' },
  { name: 'AUTOMATIONS_ENABLED', value: 'true' },
  { name: 'AGENT_CODING_ENABLED', value: 'true', requires: ['AGENT_POLICIES_ENABLED', 'AUTOMATIONS_ENABLED'] },
  { name: 'AGENT_APPROVALS_ENABLED', value: 'true', requires: ['AGENT_CODING_ENABLED'] },
  { name: 'AGENT_AUTONOMY_ENABLED', value: 'true' },
  { name: 'AGENT_MISSIONS_ENABLED', value: 'true' },
  // Each purpose still runs only for an owner who stored a TypeSafe key, and `TYPESAFE_EGRESS=off`
  // stops every call; `execution-risk` also needs the owner to enable the advisor in policy.
  { name: 'DECISION_PLANE_PURPOSES', value: AUTONOMOUS_DECISION_PURPOSES.join(',') }
];

const PROFILE_FLAGS: Readonly<Record<DeploymentProfile, readonly ProfileFlag[]>> = {
  minimal: [],
  standard: STANDARD_FLAGS,
  autonomous: AUTONOMOUS_FLAGS
};

/** Every flag any profile can default, for diagnostics and documentation tests. */
export const DEPLOYMENT_PROFILE_FLAG_NAMES: readonly string[] = AUTONOMOUS_FLAGS.map((flag) => flag.name);

/** The flag defaults a profile carries, in application order. */
export function deploymentProfileDefaults(profile: DeploymentProfile): Readonly<Record<string, string>> {
  return Object.fromEntries(PROFILE_FLAGS[profile].map((flag) => [flag.name, flag.value]));
}

export type EnvironmentSource = Readonly<Record<string, string | undefined>>;

export type DeploymentProfileFlagSource = 'explicit' | 'profile' | 'default';

export type ResolvedDeploymentProfile = {
  readonly profile: DeploymentProfile;
  /** The input environment plus the profile defaults it did not set itself. */
  readonly environment: EnvironmentSource;
  /** Flag names whose value came from the profile. */
  readonly applied: readonly string[];
  /** Where each profile-managed flag's effective value came from. */
  readonly sources: Readonly<Record<string, DeploymentProfileFlagSource>>;
};

/** A variable is explicit when it is defined at all; an empty value is an operator's choice too. */
const isExplicit = (environment: EnvironmentSource, name: string): boolean => environment[name] !== undefined;

const isOn = (value: string | undefined): boolean => value === 'true';

/**
 * Applies `CLOUD_HARNESS_PROFILE` to an environment. Unset selects `minimal`, which applies
 * nothing, so a deployment that never sets it reads exactly the variables it did before. An
 * unknown value throws: a misspelt profile must not silently start a narrower or wider instance.
 */
export function resolveDeploymentProfile(environment: EnvironmentSource): ResolvedDeploymentProfile {
  const raw = environment[DEPLOYMENT_PROFILE_ENV];
  const parsed = DeploymentProfileSchema.safeParse(raw === undefined || raw.trim() === '' ? DEFAULT_DEPLOYMENT_PROFILE : raw.trim());
  if (!parsed.success) {
    throw new Error(`${DEPLOYMENT_PROFILE_ENV} must be one of ${DeploymentProfileSchema.options.join(', ')}`);
  }
  const profile = parsed.data;
  const merged: Record<string, string | undefined> = { ...environment };
  const applied: string[] = [];
  const sources: Record<string, DeploymentProfileFlagSource> = {};
  for (const name of DEPLOYMENT_PROFILE_FLAG_NAMES) sources[name] = isExplicit(environment, name) ? 'explicit' : 'default';
  for (const flag of PROFILE_FLAGS[profile]) {
    if (isExplicit(environment, flag.name)) continue;
    if (flag.requires?.some((name) => !isOn(merged[name]))) continue;
    merged[flag.name] = flag.value;
    applied.push(flag.name);
    sources[flag.name] = 'profile';
  }
  return { profile, environment: merged, applied, sources };
}
