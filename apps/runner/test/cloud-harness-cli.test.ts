import { RunnerConfigSchema, type RunnerConfig } from '@cloud-harness/contracts';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli/cloud-harness.js';
import { ConnectError, planClientConnection } from '../src/cli/connect-config.js';
import { formatDoctorReport, redactSecrets, runDoctor, type DoctorDependencies } from '../src/cli/doctor.js';

const OWNER_TOKEN = 'owner-bearer-token-value-0123456789abcdef';
const PRIVATE_KEY = '-----BEGIN PRIVATE KEY-----MIIEvQIBADANBgkqhkiG9w0BAQEFAASC-----END PRIVATE KEY-----';
const RUNNER_TOKEN = 'runner-service-token-value-0123456789ab';

const accessEnvironment = {
  AUTH_MODE: 'cloudflare-access',
  API_PUBLIC_HOSTS: 'localhost,harness.example.com',
  API_KEY_AUTH_ENABLED: 'true',
  API_KEY_GATEWAY_PUBLIC_URL: 'https://api.harness.example.com',
  MCP_BEARER_TOKEN: OWNER_TOKEN
};

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, output: { out: (text: string) => out.push(text), err: (text: string) => err.push(text) } };
}

describe('cloud-harness connect', () => {
  it('prints Claude Code on the API-key lane with /mcp?profile=core and a token reference only', () => {
    const plan = planClientConnection({ client: 'claude' }, accessEnvironment);
    expect(plan).toMatchObject({ lane: 'api-key', endpoint: 'https://api.harness.example.com/mcp?profile=core' });
    expect(plan.config).toContain("claude mcp add cloudharness --scope user --transport http 'https://api.harness.example.com/mcp?profile=core'");
    expect(plan.config).toContain('Authorization: Bearer $CLOUD_HARNESS_MCP_TOKEN');
  });

  it('routes ChatGPT and Codex to the Managed OAuth host by default', () => {
    expect(planClientConnection({ client: 'chatgpt' }, accessEnvironment)).toMatchObject({ lane: 'oauth', config: 'https://harness.example.com/mcp?profile=core' });
    const codex = planClientConnection({ client: 'codex' }, accessEnvironment);
    expect(codex.lane).toBe('oauth');
    expect(codex.config).toContain('url = "https://harness.example.com/mcp?profile=core"');
    expect(codex.config).toContain('callback_port = 3118');
    expect(codex.notes.join('\n')).toContain('codex mcp login cloudharness');
  });

  it('renders Codex, Cursor and Gemini static-header configuration', () => {
    expect(planClientConnection({ client: 'codex', lane: 'api-key' }, accessEnvironment).config).toContain('bearer_token_env_var = "CLOUD_HARNESS_MCP_TOKEN"');
    const cursor = JSON.parse(planClientConnection({ client: 'cursor' }, accessEnvironment).config) as { mcpServers: Record<string, { url: string; headers: Record<string, string> }> };
    expect(cursor.mcpServers.cloudharness).toEqual({ url: 'https://api.harness.example.com/mcp?profile=core', headers: { Authorization: 'Bearer ${env:CLOUD_HARNESS_MCP_TOKEN}' } });
    expect(planClientConnection({ client: 'gemini' }, accessEnvironment).config).toContain("gemini mcp add cloudharness --transport http 'https://api.harness.example.com/mcp?profile=core'");
  });

  it('uses the bearer lane on an owner-bearer instance and never prints the configured token', () => {
    for (const client of ['claude', 'codex', 'cursor', 'gemini'] as const) {
      const plan = planClientConnection({ client }, { API_PUBLIC_HOSTS: 'mcp.example.com', MCP_BEARER_TOKEN: OWNER_TOKEN });
      expect(plan.lane).toBe('bearer');
      expect(JSON.stringify(plan)).not.toContain(OWNER_TOKEN);
    }
  });

  it('refuses unsupported or unsafe combinations', () => {
    expect(() => planClientConnection({ client: 'chatgpt', lane: 'api-key' }, accessEnvironment)).toThrow(ConnectError);
    expect(() => planClientConnection({ client: 'chatgpt', lane: 'oauth' }, { API_PUBLIC_HOSTS: 'mcp.example.com' })).toThrow(/oauth lane needs/);
    expect(() => planClientConnection({ client: 'cursor' }, { ...accessEnvironment, API_KEY_AUTH_ENABLED: 'false' })).toThrow(/API-key gateway/);
    expect(() => planClientConnection({ client: 'claude', url: 'http://harness.example.com' }, accessEnvironment)).toThrow(/https/);
    expect(() => planClientConnection({ client: 'claude', url: 'https://user:pass@harness.example.com' }, accessEnvironment)).toThrow(/credentials/);
    expect(() => planClientConnection({ client: 'claude' }, { API_PUBLIC_HOSTS: 'localhost' })).toThrow(/no public host/);
    expect(() => planClientConnection({ client: 'claude' }, { AUTH_MODE: 'bogus' })).toThrow(/AUTH_MODE/);
  });

  it('normalizes an explicit URL and honours --full', () => {
    const plan = planClientConnection({ client: 'claude', url: 'https://harness.example.com/mcp/', toolProfile: 'full', lane: 'oauth' }, {});
    expect(plan.endpoint).toBe('https://harness.example.com/mcp');
    expect(planClientConnection({ client: 'claude', url: 'http://127.0.0.1:3100', lane: 'bearer' }, {}).endpoint).toBe('http://127.0.0.1:3100/mcp?profile=core');
  });

  it('exits non-zero with usage on bad input and prints JSON on request', async () => {
    const bad = capture();
    expect(await main(['connect', 'vim'], bad.output, accessEnvironment)).toBe(2);
    expect(await main(['connect', 'claude', '--lane', 'magic'], bad.output, accessEnvironment)).toBe(2);
    expect(await main(['frobnicate'], bad.output, accessEnvironment)).toBe(2);
    const good = capture();
    expect(await main(['connect', 'cursor', '--json'], good.output, accessEnvironment)).toBe(0);
    expect(JSON.parse(good.out.join(''))).toMatchObject({ client: 'cursor', lane: 'api-key' });
    expect(good.out.join('')).not.toContain(OWNER_TOKEN);
  });
});

function runnerConfig(overrides: Record<string, unknown> = {}): RunnerConfig {
  return RunnerConfigSchema.parse({ serviceToken: RUNNER_TOKEN, jobsRoot: '/var/lib/cloud-harness/jobs', stateDb: '/var/lib/cloud-harness/state/db', executorImage: 'cloud-harness-executor:local', allowedGitHosts: ['github.com'], ...overrides });
}

function doctorDependencies(overrides: Partial<DoctorDependencies> = {}): DoctorDependencies {
  return {
    environment: { RUNNER_TOKEN, MCP_BEARER_TOKEN: OWNER_TOKEN, GITHUB_APP_PRIVATE_KEY: PRIVATE_KEY, API_PUBLIC_HOSTS: 'mcp.example.com' },
    loadRunnerConfig: () => ({ config: runnerConfig(), profileDefaults: [] }),
    dockerServerVersion: async () => '27.3.1',
    attestDependencyEgress: async () => ({ ok: true }),
    ...overrides
  };
}

describe('cloud-harness doctor', () => {
  it('passes a healthy instance and reports secret presence without values', async () => {
    const report = await runDoctor(doctorDependencies());
    expect(report.ok).toBe(true);
    expect(report.checks.map((check) => check.id)).toEqual(['profile', 'config', 'docker', 'egress', 'github', 'oauth', 'models']);
    const text = formatDoctorReport(report);
    expect(text).toContain('effective profile: minimal');
    expect(text).toContain('MCP_BEARER_TOKEN: not checked (only the API container receives it');
    expect(text).not.toContain('MCP_BEARER_TOKEN: absent');
    expect(text).toContain('GITHUB_APP_PRIVATE_KEY: present');
    expect(text).not.toContain(OWNER_TOKEN);
    expect(text).not.toContain(PRIVATE_KEY);
    expect(text).not.toContain(RUNNER_TOKEN);
  });

  it('reports which flags the profile defaulted and which explicit values won', async () => {
    const report = await runDoctor(doctorDependencies({ environment: { CLOUD_HARNESS_PROFILE: 'standard', PACKAGES_ENABLED: 'false' } }));
    const profile = report.checks.find((check) => check.id === 'profile');
    expect(profile?.detail).toContain('effective profile: standard');
    expect(profile?.detail.join('\n')).toMatch(/defaulted by the profile: AGENT_TRACES_ENABLED, NOTIFICATIONS_ENABLED, AGENT_SESSION_PERSISTENCE_ENABLED/);
    expect(profile?.detail.join('\n')).toContain('set explicitly (wins over the profile): PACKAGES_ENABLED');
  });

  it('fails when Docker is unreachable and the default network profile needs attestation', async () => {
    const report = await runDoctor(doctorDependencies({ dockerServerVersion: async () => { throw new Error('connect ENOENT /var/run/docker.sock'); } }));
    expect(report.ok).toBe(false);
    expect(report.checks.find((check) => check.id === 'docker')?.status).toBe('fail');
    expect(report.checks.find((check) => check.id === 'egress')?.status).toBe('fail');
  });

  it('fails an unattested dependency-access default, and only warns when network-none is the default', async () => {
    const attest = async () => ({ ok: false, reason: 'dedicated bridge network is not found' });
    const failing = await runDoctor(doctorDependencies({ attestDependencyEgress: attest }));
    expect(failing.checks.find((check) => check.id === 'egress')).toMatchObject({ status: 'fail' });
    const isolated = await runDoctor(doctorDependencies({
      attestDependencyEgress: attest,
      loadRunnerConfig: () => ({ config: runnerConfig({ networkProfile: 'network-none' }), profileDefaults: [] })
    }));
    expect(isolated.checks.find((check) => check.id === 'egress')).toMatchObject({ status: 'warn' });
    expect(isolated.ok).toBe(true);
  });

  it('fails on an invalid configuration and redacts a secret quoted in the error', async () => {
    const report = await runDoctor(doctorDependencies({ loadRunnerConfig: () => { throw new Error(`bad value ${OWNER_TOKEN} for RUNNER_TOKEN`); } }));
    expect(report.ok).toBe(false);
    const text = formatDoctorReport(report);
    expect(text).toContain('bad value [redacted]');
    expect(text).not.toContain(OWNER_TOKEN);
  });

  it('fails an unknown profile', async () => {
    const report = await runDoctor(doctorDependencies({ environment: { CLOUD_HARNESS_PROFILE: 'maximum' } }));
    expect(report.checks[0]).toMatchObject({ id: 'profile', status: 'fail' });
    expect(report.ok).toBe(false);
  });

  it('flags a non-https or foreign downstream OAuth redirect URL', async () => {
    const insecure = await runDoctor(doctorDependencies({ environment: { API_PUBLIC_HOSTS: 'mcp.example.com', MCP_DOWNSTREAM_OAUTH_REDIRECT_URL: 'http://mcp.example.com/cb' } }));
    expect(insecure.checks.find((check) => check.id === 'oauth')?.status).toBe('fail');
    const foreign = await runDoctor(doctorDependencies({ environment: { API_PUBLIC_HOSTS: 'mcp.example.com', MCP_DOWNSTREAM_OAUTH_REDIRECT_URL: 'https://other.example.com/cb' } }));
    expect(foreign.checks.find((check) => check.id === 'oauth')?.status).toBe('warn');
  });

  it('redacts secrets read from *_FILE paths', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'doctor-redaction-'));
    try {
      const keyFile = join(directory, 'github-app.pem');
      writeFileSync(keyFile, `${PRIVATE_KEY}\n`);
      const environment = { GITHUB_APP_PRIVATE_KEY_FILE: keyFile, MISSING_TOKEN_FILE: join(directory, 'absent') };
      expect(redactSecrets(`key ${PRIVATE_KEY} leaked`, environment)).toBe('key [redacted] leaked');
      const report = await runDoctor(doctorDependencies({
        environment,
        loadRunnerConfig: () => { throw new Error(`cannot parse ${PRIVATE_KEY}`); }
      }));
      const text = formatDoctorReport(report);
      expect(text).toContain('cannot parse [redacted]');
      expect(text).not.toContain(PRIVATE_KEY);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('redacts only secret-named values of a useful length', () => {
    expect(redactSecrets('token abcdefgh and host mcp.example.com', { SOME_TOKEN: 'abcdefgh', API_PUBLIC_HOSTS: 'mcp.example.com', SHORT_SECRET: 'ab' }))
      .toBe('token [redacted] and host mcp.example.com');
  });
});

describe('cloud-harness doctor --json', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('prints parseable JSON on stdout when a deployment profile defaults flags', async () => {
    vi.stubEnv('RUNNER_TOKEN', 'r'.repeat(32));
    vi.stubEnv('CLOUD_HARNESS_PROFILE', 'standard');
    // Node writes console.info and console.log to stdout and console.warn/error to stderr, so
    // route them the same way to see exactly what a shell pipeline would receive.
    const stdout: string[] = [];
    const stderr: string[] = [];
    const toStdout = (...parts: unknown[]) => { stdout.push(`${parts.join(' ')}\n`); };
    const toStderr = (...parts: unknown[]) => { stderr.push(`${parts.join(' ')}\n`); };
    vi.spyOn(console, 'info').mockImplementation(toStdout);
    vi.spyOn(console, 'log').mockImplementation(toStdout);
    vi.spyOn(console, 'warn').mockImplementation(toStderr);
    vi.spyOn(console, 'error').mockImplementation(toStderr);

    await main(['doctor', '--json'], { out: (text) => stdout.push(text), err: (text) => stderr.push(text) }, process.env, {
      dockerServerVersion: async () => '27.3.1',
      attestDependencyEgress: async () => ({ ok: true })
    });

    const report = JSON.parse(stdout.join('')) as { checks: Array<{ id: string; detail: string[] }> };
    expect(report.checks.find((check) => check.id === 'profile')?.detail).toContain('effective profile: standard');
    expect(stderr.join('')).toContain('[runner-config] CLOUD_HARNESS_PROFILE=standard defaulted');
  });
});
