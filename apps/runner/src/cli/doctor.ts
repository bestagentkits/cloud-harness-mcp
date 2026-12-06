import { readFileSync, statSync } from 'node:fs';
import {
  DEPLOYMENT_PROFILE_FLAG_NAMES,
  isMultiPrincipal,
  resolveDeploymentProfile,
  type EnvironmentSource,
  type RunnerConfig
} from '@cloud-harness/contracts';
import type { RunnerConfigLoadResult } from '../config.js';
import { githubUserAuthorizationUnavailable } from '../config.js';
import type { FirewallAttestationResult } from '../host-firewall-attestor.js';

/**
 * `cloud-harness doctor`: a read-only diagnosis of one instance's configuration and host
 * authority. It reports whether each secret is present, never its value, and every line it
 * prints passes through `redactSecrets`, so an error message that quotes a configured secret
 * cannot leak it either.
 */
export type DoctorStatus = 'ok' | 'warn' | 'fail' | 'skip';
export type DoctorCheck = { id: string; title: string; status: DoctorStatus; detail: string[] };
export type DoctorReport = { ok: boolean; checks: DoctorCheck[] };

export type DoctorDependencies = {
  environment: EnvironmentSource;
  loadRunnerConfig: () => RunnerConfigLoadResult;
  /** Resolves the Docker server version, or throws when the Docker API cannot be reached. */
  dockerServerVersion: () => Promise<string>;
  attestDependencyEgress: (config: RunnerConfig) => Promise<FirewallAttestationResult>;
};

const SECRET_NAME = /(TOKEN|SECRET|PASSWORD|PRIVATE_KEY|KEYRING|API_KEY|CREDENTIAL)/u;
const MIN_REDACTED_LENGTH = 6;
/** Secret files larger than this are not read for redaction; no configured secret comes close. */
const MAX_SECRET_FILE_BYTES = 1024 * 1024;

/** Reads a `*_FILE` secret the way the config loaders do (trimmed), or nothing when it cannot be read. */
function secretFileContents(path: string): string | undefined {
  try {
    const stats = statSync(path);
    if (!stats.isFile() || stats.size > MAX_SECRET_FILE_BYTES) return undefined;
    return readFileSync(path, 'utf8').trim();
  } catch {
    return undefined;
  }
}

/**
 * Every configured secret value: secret-named variables and the contents of their `*_FILE`
 * counterparts, longest first so a value containing a shorter one is replaced whole.
 */
function secretValues(environment: EnvironmentSource): string[] {
  const values = new Set<string>();
  for (const [name, value] of Object.entries(environment)) {
    if (!SECRET_NAME.test(name) || typeof value !== 'string' || !value.trim()) continue;
    const secret = name.endsWith('_FILE') ? secretFileContents(value.trim()) : value;
    if (secret !== undefined && secret.length >= MIN_REDACTED_LENGTH) values.add(secret);
  }
  return [...values].sort((left, right) => right.length - left.length);
}

const redactValues = (text: string, values: readonly string[]): string =>
  values.reduce((redacted, value) => redacted.split(value).join('[redacted]'), text);

/** Replaces every configured secret value found in `text`, including secrets read from `*_FILE` paths. */
export function redactSecrets(text: string, environment: EnvironmentSource): string {
  return redactValues(text, secretValues(environment));
}

const present = (environment: EnvironmentSource, name: string): boolean =>
  Boolean(environment[name]?.trim()) || Boolean(environment[`${name}_FILE`]?.trim());
const presence = (environment: EnvironmentSource, name: string): string => `${name}: ${present(environment, name) ? 'present' : 'absent'}`;

const errorText = (error: unknown): string => {
  if (error && typeof error === 'object' && 'issues' in error && Array.isArray((error as { issues: unknown }).issues)) {
    return (error as { issues: Array<{ path?: unknown[]; message?: string }> }).issues
      .map((issue) => `${(issue.path ?? []).join('.') || '(root)'}: ${issue.message ?? 'invalid'}`)
      .join('; ');
  }
  return error instanceof Error ? error.message : String(error);
};

function profileCheck(environment: EnvironmentSource): DoctorCheck {
  try {
    const resolved = resolveDeploymentProfile(environment);
    const detail = [`effective profile: ${resolved.profile}`];
    const fromProfile = DEPLOYMENT_PROFILE_FLAG_NAMES.filter((name) => resolved.sources[name] === 'profile');
    const explicit = DEPLOYMENT_PROFILE_FLAG_NAMES.filter((name) => resolved.sources[name] === 'explicit');
    detail.push(`defaulted by the profile: ${fromProfile.length ? fromProfile.join(', ') : 'none'}`);
    detail.push(`set explicitly (wins over the profile): ${explicit.length ? explicit.join(', ') : 'none'}`);
    return { id: 'profile', title: 'Deployment capability profile', status: 'ok', detail };
  } catch (error) {
    return { id: 'profile', title: 'Deployment capability profile', status: 'fail', detail: [errorText(error)] };
  }
}

function featureSummary(config: RunnerConfig): string[] {
  const on = (value: boolean | undefined) => (value ? 'on' : 'off');
  return [
    `packages ${on(config.packagesEnabled)}, notifications ${on(config.notificationsEnabled)}, traces ${on(config.agentTraces.enabled)}`,
    `automations ${on(config.automationsEnabled)}, policies ${on(config.agentPoliciesEnabled)}, coding ${on(config.agentCodingEnabled)}, approvals ${on(config.agentApprovalsEnabled)}`,
    `decision plane purposes: ${config.decisionPlanePurposes.length ? config.decisionPlanePurposes.join(', ') : 'none'} (TypeSafe egress ${config.typesafeEgress})`
  ];
}

function githubCheck(config: RunnerConfig, environment: EnvironmentSource): DoctorCheck {
  const detail = [
    `GitHub App: ${config.githubApp ? 'configured' : 'not configured'}`,
    presence(environment, 'GITHUB_APP_PRIVATE_KEY'),
    presence(environment, 'GITHUB_APP_CLIENT_SECRET'),
    `GH_TOKEN/GITHUB_TOKEN fallback: ${config.githubToken ? 'present' : 'absent'}`
  ];
  if (githubUserAuthorizationUnavailable(config)) {
    detail.push('GitHub user authorization is unavailable: set GITHUB_APP_CLIENT_ID and GITHUB_APP_CLIENT_SECRET to bind installations from the Dashboard');
    return { id: 'github', title: 'GitHub authorization', status: 'warn', detail };
  }
  if (!config.githubApp && !config.githubToken) {
    detail.push('only public repositories can be cloned');
    return { id: 'github', title: 'GitHub authorization', status: 'warn', detail };
  }
  if (config.githubToken && isMultiPrincipal(config.authMode)) {
    detail.push('the GH_TOKEN fallback is used only in owner-bearer mode');
  }
  return { id: 'github', title: 'GitHub authorization', status: 'ok', detail };
}

const httpsHost = (value: string | undefined): string | undefined => {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' ? url.host : undefined;
  } catch {
    return undefined;
  }
};

function oauthCheck(config: RunnerConfig, environment: EnvironmentSource): DoctorCheck {
  const mode = config.authMode ?? 'owner-bearer';
  const detail = [`AUTH_MODE: ${mode}`];
  let status: DoctorStatus = 'ok';
  const publicHosts = (environment.API_PUBLIC_HOSTS ?? '').split(',').map((host) => host.trim()).filter(Boolean);
  detail.push(`public hosts: ${publicHosts.length ? publicHosts.join(', ') : 'none'}`);
  if (mode === 'owner-bearer') {
    detail.push('MCP_BEARER_TOKEN: not checked (only the API container receives it, so the runner cannot see it)');
  }
  if (mode === 'cloudflare-access') {
    detail.push(`Managed OAuth session settings: ${config.cloudflareAccessOAuth ? 'configured' : 'not configured'}`);
    detail.push(presence(environment, 'CLOUDFLARE_ACCESS_API_TOKEN'));
  }
  const redirect = environment.MCP_DOWNSTREAM_OAUTH_REDIRECT_URL;
  if (redirect) {
    const host = httpsHost(redirect);
    if (!host) {
      status = 'fail';
      detail.push('MCP_DOWNSTREAM_OAUTH_REDIRECT_URL must be an https URL');
    } else if (!publicHosts.includes(host)) {
      status = 'warn';
      detail.push(`MCP_DOWNSTREAM_OAUTH_REDIRECT_URL host ${host} is not in API_PUBLIC_HOSTS`);
    } else {
      detail.push(`downstream MCP OAuth redirect: ${redirect}`);
    }
  } else {
    detail.push('downstream MCP OAuth redirect: not configured (downstream OAuth servers cannot be connected)');
  }
  if (environment.API_KEY_AUTH_ENABLED === 'true') {
    const gateway = httpsHost(environment.API_KEY_GATEWAY_PUBLIC_URL);
    detail.push(`API-key gateway: ${gateway ?? 'enabled without a valid https API_KEY_GATEWAY_PUBLIC_URL'}`);
    if (!gateway) status = 'fail';
  }
  return { id: 'oauth', title: 'Authentication and OAuth redirects', status, detail };
}

function modelProfilesCheck(config: RunnerConfig): DoctorCheck {
  if (!config.agents) {
    return { id: 'models', title: 'Agent model profiles', status: 'skip', detail: ['managed agents are not configured (AGENT_IMAGE, AGENT_GATEWAY_URL, AGENT_PROFILES_*)'] };
  }
  const ids = config.agents.profiles.map((profile) => `${profile.id} (${profile.provider}/${profile.model})`);
  return {
    id: 'models',
    title: 'Agent model profiles',
    status: 'ok',
    detail: [`${ids.length} active: ${ids.join(', ')}`, `session persistence ${config.agents.sessionPersistenceEnabled ? 'on' : 'off'}, autonomy ${config.agents.autonomyEnabled ? 'on' : 'off'}, missions ${config.agents.missionsEnabled ? 'on' : 'off'}`]
  };
}

export async function runDoctor(dependencies: DoctorDependencies): Promise<DoctorReport> {
  const { environment } = dependencies;
  const checks: DoctorCheck[] = [profileCheck(environment)];
  let loaded: RunnerConfigLoadResult | undefined;
  try {
    loaded = dependencies.loadRunnerConfig();
    const detail = featureSummary(loaded.config);
    if (loaded.secretReadinessError) detail.push(loaded.secretReadinessError);
    detail.push(presence(environment, 'RUNNER_TOKEN'), presence(environment, 'SECRET_KEYRING'));
    checks.push({ id: 'config', title: 'Runner configuration', status: loaded.secretReadinessError ? 'warn' : 'ok', detail });
  } catch (error) {
    checks.push({ id: 'config', title: 'Runner configuration', status: 'fail', detail: [errorText(error)] });
  }

  let dockerReachable = false;
  try {
    const version = await dependencies.dockerServerVersion();
    dockerReachable = true;
    checks.push({ id: 'docker', title: 'Docker authority', status: 'ok', detail: [`Docker server ${version}`] });
  } catch (error) {
    checks.push({ id: 'docker', title: 'Docker authority', status: 'fail', detail: [`the Docker API is unreachable: ${errorText(error)}`] });
  }

  if (!loaded) {
    checks.push({ id: 'egress', title: 'dependency-access egress attestation', status: 'skip', detail: ['the runner configuration did not load'] });
  } else {
    const instanceDefault = loaded.config.networkProfile;
    if (!dockerReachable) {
      checks.push({ id: 'egress', title: 'dependency-access egress attestation', status: instanceDefault === 'dependency-access' ? 'fail' : 'skip', detail: ['needs the Docker API'] });
    } else {
      try {
        const attestation = await dependencies.attestDependencyEgress(loaded.config);
        const failed: DoctorStatus = instanceDefault === 'dependency-access' ? 'fail' : 'warn';
        checks.push({
          id: 'egress',
          title: 'dependency-access egress attestation',
          status: attestation.ok ? 'ok' : failed,
          detail: [
            `instance default network profile: ${instanceDefault}`,
            attestation.ok ? 'attested: the dedicated bridge and host firewall rules are in place' : `not attested: ${attestation.reason ?? 'verification failed'}; dependency-access workspaces fail closed with DEPENDENCY_EGRESS_UNAVAILABLE`
          ]
        });
      } catch (error) {
        checks.push({ id: 'egress', title: 'dependency-access egress attestation', status: 'fail', detail: [errorText(error)] });
      }
    }
    checks.push(githubCheck(loaded.config, environment), oauthCheck(loaded.config, environment), modelProfilesCheck(loaded.config));
  }

  const secrets = secretValues(environment);
  const redacted = checks.map((check) => ({ ...check, detail: check.detail.map((line) => redactValues(line, secrets)) }));
  return { ok: redacted.every((check) => check.status !== 'fail'), checks: redacted };
}

const MARK: Record<DoctorStatus, string> = { ok: 'ok  ', warn: 'warn', fail: 'FAIL', skip: 'skip' };

export function formatDoctorReport(report: DoctorReport): string {
  const lines: string[] = [];
  for (const check of report.checks) {
    lines.push(`[${MARK[check.status]}] ${check.title}`);
    for (const line of check.detail) lines.push(`       ${line}`);
  }
  lines.push('', report.ok ? 'doctor: no failing checks' : 'doctor: at least one check failed');
  return `${lines.join('\n')}\n`;
}
