import { describe, expect, it } from 'vitest';
import {
  AUTONOMOUS_DECISION_PURPOSES,
  DEPLOYMENT_PROFILE_FLAG_NAMES,
  IMPLEMENTED_DECISION_PURPOSES,
  deploymentProfileDefaults,
  resolveDeploymentProfile
} from '../src/index.js';

describe('deployment capability profiles', () => {
  it('applies nothing when CLOUD_HARNESS_PROFILE is unset, so existing deployments read the same environment', () => {
    const environment = { AUTOMATIONS_ENABLED: 'true', OTHER: 'x' };
    const resolved = resolveDeploymentProfile(environment);
    expect(resolved.profile).toBe('minimal');
    expect(resolved.applied).toEqual([]);
    expect(resolved.environment).toEqual(environment);
  });

  it('treats an empty or minimal profile exactly like an unset one', () => {
    expect(resolveDeploymentProfile({ CLOUD_HARNESS_PROFILE: '' }).applied).toEqual([]);
    expect(resolveDeploymentProfile({ CLOUD_HARNESS_PROFILE: 'minimal' }).applied).toEqual([]);
    expect(deploymentProfileDefaults('minimal')).toEqual({});
  });

  it('fails closed on an unknown profile name', () => {
    expect(() => resolveDeploymentProfile({ CLOUD_HARNESS_PROFILE: 'full' })).toThrow(/must be one of minimal, standard, autonomous/);
    expect(() => resolveDeploymentProfile({ CLOUD_HARNESS_PROFILE: 'Autonomous' })).toThrow();
  });

  it('standard enables traces, notifications, packages, session persistence and typed events only', () => {
    const resolved = resolveDeploymentProfile({ CLOUD_HARNESS_PROFILE: 'standard' });
    expect(resolved.applied).toEqual(['AGENT_TRACES_ENABLED', 'NOTIFICATIONS_ENABLED', 'PACKAGES_ENABLED', 'AGENT_SESSION_PERSISTENCE_ENABLED', 'AGENT_EVENTS_V2']);
    expect(resolved.environment.AGENT_POLICIES_ENABLED).toBeUndefined();
    expect(resolved.environment.AGENT_CODING_ENABLED).toBeUndefined();
    expect(resolved.environment.DECISION_PLANE_PURPOSES).toBeUndefined();
  });

  it('autonomous adds policies, automations, coding, approvals, autonomy, missions and the Decision Plane purposes', () => {
    const resolved = resolveDeploymentProfile({ CLOUD_HARNESS_PROFILE: 'autonomous' });
    expect(resolved.environment).toMatchObject({
      AGENT_POLICIES_ENABLED: 'true',
      AUTOMATIONS_ENABLED: 'true',
      AGENT_CODING_ENABLED: 'true',
      AGENT_APPROVALS_ENABLED: 'true',
      AGENT_AUTONOMY_ENABLED: 'true',
      AGENT_MISSIONS_ENABLED: 'true',
      DECISION_PLANE_PURPOSES: AUTONOMOUS_DECISION_PURPOSES.join(',')
    });
    expect(resolved.applied).toHaveLength(DEPLOYMENT_PROFILE_FLAG_NAMES.length);
  });

  it('enables an explicit allowlist of purposes: any purpose that sends new data stays an operator opt-in', () => {
    expect(AUTONOMOUS_DECISION_PURPOSES).toEqual(['failure-classification', 'mcp-routing', 'execution-risk']);
    for (const optIn of ['context-selection', 'supervision', 'test-selection', 'failure-diagnosis']) expect(AUTONOMOUS_DECISION_PURPOSES).not.toContain(optIn);
    for (const purpose of AUTONOMOUS_DECISION_PURPOSES) expect(IMPLEMENTED_DECISION_PURPOSES).toContain(purpose);
  });

  it('never defaults the lockfile install executor or any network or security setting', () => {
    const resolved = resolveDeploymentProfile({ CLOUD_HARNESS_PROFILE: 'autonomous' });
    for (const name of ['AGENT_CODING_PACKAGE_INSTALL_ENABLED', 'WORKSPACE_NETWORK_PROFILE', 'TYPESAFE_EGRESS', 'ENABLE_KIT_LOCK_INSTALL', 'AGENT_DURABLE_RUNTIME_ENABLED', 'API_ALLOWED_ORIGINS', 'PACKAGES_APPROVAL_MODE']) {
      expect(resolved.environment[name]).toBeUndefined();
    }
  });

  it('never defaults pull request remediation on: the operator opts in to update pushes explicitly', () => {
    expect(DEPLOYMENT_PROFILE_FLAG_NAMES).not.toContain('AGENT_REMEDIATION_ENABLED');
    for (const profile of ['minimal', 'standard', 'autonomous'] as const) {
      expect(deploymentProfileDefaults(profile)).not.toHaveProperty('AGENT_REMEDIATION_ENABLED');
    }
  });

  it('lets an explicit value win over the profile, including false and empty values', () => {
    const resolved = resolveDeploymentProfile({
      CLOUD_HARNESS_PROFILE: 'autonomous',
      PACKAGES_ENABLED: 'false',
      NOTIFICATIONS_ENABLED: '',
      DECISION_PLANE_PURPOSES: 'mcp-routing'
    });
    expect(resolved.environment.PACKAGES_ENABLED).toBe('false');
    expect(resolved.environment.NOTIFICATIONS_ENABLED).toBe('');
    expect(resolved.environment.DECISION_PLANE_PURPOSES).toBe('mcp-routing');
    expect(resolved.applied).not.toContain('PACKAGES_ENABLED');
    expect(resolved.sources).toMatchObject({ PACKAGES_ENABLED: 'explicit', NOTIFICATIONS_ENABLED: 'explicit', AGENT_TRACES_ENABLED: 'profile' });
  });

  it('does not turn a kill switch on a prerequisite into a startup failure for profile-defaulted dependents', () => {
    const resolved = resolveDeploymentProfile({ CLOUD_HARNESS_PROFILE: 'autonomous', AUTOMATIONS_ENABLED: 'false' });
    expect(resolved.environment.AGENT_CODING_ENABLED).toBeUndefined();
    expect(resolved.environment.AGENT_APPROVALS_ENABLED).toBeUndefined();
    expect(resolved.sources.AGENT_CODING_ENABLED).toBe('default');
    expect(resolved.environment.AGENT_POLICIES_ENABLED).toBe('true');
  });

  it('leaves an explicit dependent untouched so the config schema can refuse it', () => {
    const resolved = resolveDeploymentProfile({ CLOUD_HARNESS_PROFILE: 'autonomous', AUTOMATIONS_ENABLED: 'false', AGENT_CODING_ENABLED: 'true' });
    expect(resolved.environment).toMatchObject({ AUTOMATIONS_ENABLED: 'false', AGENT_CODING_ENABLED: 'true' });
    expect(resolved.sources).toMatchObject({ AUTOMATIONS_ENABLED: 'explicit', AGENT_CODING_ENABLED: 'explicit' });
  });

  it('does not mutate the input environment', () => {
    const environment = { CLOUD_HARNESS_PROFILE: 'standard' };
    resolveDeploymentProfile(environment);
    expect(environment).toEqual({ CLOUD_HARNESS_PROFILE: 'standard' });
  });
});
