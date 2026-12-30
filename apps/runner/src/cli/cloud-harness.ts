#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { loadRunnerConfigWithReadiness } from '../config.js';
import { runDocker } from '../docker-engine.js';
import { NetworkProfileManager } from '../network-profile-manager.js';
import { chatGptCommand } from './chatgpt-oauth.js';
import { CONNECT_CLIENTS, CONNECT_LANES, ConnectError, planClientConnection, type ConnectClient, type ConnectLane } from './connect-config.js';
import { formatDoctorReport, redactSecrets, runDoctor, type DoctorDependencies } from './doctor.js';

const USAGE = `Usage:
  cloud-harness doctor [--json]
  cloud-harness chatgpt <status|connect|models|verify|disconnect>
  cloud-harness connect <${CONNECT_CLIENTS.join('|')}> [--lane ${CONNECT_LANES.join('|')}] [--url <origin>] [--full] [--json]

doctor   Checks Docker authority, dependency-access egress attestation, GitHub authorization,
         authentication and OAuth redirect settings, agent model profiles and the effective
         CLOUD_HARNESS_PROFILE. It prints whether secrets are present, never their values.
chatgpt  Prototype, off by default: your own ChatGPT plan, on a locally run instance only.
connect  Prints the MCP client configuration for this instance (/mcp?profile=core by default).
         Credentials appear only as a reference to CLOUD_HARNESS_MCP_TOKEN.
`;

type Output = { out: (text: string) => void; err: (text: string) => void };
/** Host probes `doctor` runs; tests replace them so a run does not need a Docker daemon. */
type HostChecks = Pick<DoctorDependencies, 'dockerServerVersion' | 'attestDependencyEgress'>;

const defaultHostChecks: HostChecks = {
  dockerServerVersion,
  attestDependencyEgress: async (config) => await new NetworkProfileManager(config).checkAttestation()
};

const isConnectClient = (value: string | undefined): value is ConnectClient => CONNECT_CLIENTS.some((client) => client === value);
const isConnectLane = (value: string | undefined): value is ConnectLane => CONNECT_LANES.some((lane) => lane === value);

async function dockerServerVersion(): Promise<string> {
  const result = await runDocker(['version', '--format', '{{.Server.Version}}'], { timeoutMs: 10_000, maxBytes: 4_096 });
  if (result.exitCode !== 0) throw new Error(result.stderr.trim().split('\n')[0] || `docker version exited ${result.exitCode}`);
  return result.stdout.trim();
}

/** Runs one CLI invocation and returns its exit code. */
export async function main(argv: readonly string[], output: Output, environment: NodeJS.ProcessEnv = process.env, hostChecks: HostChecks = defaultHostChecks): Promise<number> {
  // Parsed by its own command: its options differ from the ones below.
  if (argv[0] === 'chatgpt') return await chatGptCommand(argv.slice(1), output, environment);
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      strict: true,
      options: {
        json: { type: 'boolean', default: false },
        lane: { type: 'string' },
        url: { type: 'string' },
        full: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false }
      }
    });
  } catch (error) {
    output.err(`${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
    return 2;
  }
  const [command, target, ...extra] = parsed.positionals;
  if (parsed.values.help || command === undefined || command === 'help') {
    output.out(USAGE);
    return command === undefined && !parsed.values.help ? 2 : 0;
  }
  if (command === 'doctor') {
    if (target !== undefined) {
      output.err(USAGE);
      return 2;
    }
    const report = await runDoctor({
      environment,
      loadRunnerConfig: loadRunnerConfigWithReadiness,
      ...hostChecks
    });
    output.out(parsed.values.json ? `${JSON.stringify(report, null, 2)}\n` : formatDoctorReport(report));
    return report.ok ? 0 : 1;
  }
  if (command === 'connect') {
    if (!isConnectClient(target) || extra.length > 0) {
      output.err(`connect needs one client: ${CONNECT_CLIENTS.join(', ')}\n`);
      return 2;
    }
    const lane = parsed.values.lane;
    if (lane !== undefined && !isConnectLane(lane)) {
      output.err(`--lane must be one of ${CONNECT_LANES.join(', ')}\n`);
      return 2;
    }
    try {
      const plan = planClientConnection({
        client: target,
        ...(lane ? { lane } : {}),
        ...(parsed.values.url ? { url: parsed.values.url } : {}),
        toolProfile: parsed.values.full ? 'full' : 'core'
      }, environment);
      if (parsed.values.json) {
        output.out(`${JSON.stringify(plan, null, 2)}\n`);
      } else {
        output.out(`# ${plan.client} via the ${plan.lane} lane: ${plan.endpoint}\n\n${plan.config}\n\n${plan.notes.map((note) => `- ${note}`).join('\n')}\n`);
      }
      return 0;
    } catch (error) {
      if (error instanceof ConnectError) {
        output.err(`connect: ${redactSecrets(error.message, environment)}\n`);
        return 1;
      }
      throw error;
    }
  }
  output.err(`unknown command: ${command}\n${USAGE}`);
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2), { out: (text) => process.stdout.write(text), err: (text) => process.stderr.write(text) })
    .then((code) => { process.exitCode = code; })
    .catch((error: unknown) => {
      process.stderr.write(`cloud-harness: ${redactSecrets(error instanceof Error ? error.message : String(error), process.env)}\n`);
      process.exitCode = 1;
    });
}
