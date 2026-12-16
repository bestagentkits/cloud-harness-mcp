import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline';
import {
  HarnessError,
  RUNTIME_ACCOUNT_SIGN_IN_TERMINAL_STATES,
  RuntimeAccountSignInViewSchema,
  RuntimeAccountUserCodeSchema,
  type AccountConnectionId,
  type ManagedCliRuntimeId,
  type RuntimeAccountSignInFailure,
  type RuntimeAccountSignInId,
  type RuntimeAccountSignInState,
  type RuntimeAccountSignInView
} from '@cloud-harness/contracts';
import { runDocker, spawnDocker } from './docker-engine.js';
import { NATIVE_HOME_MOUNT, PROVIDER_EGRESS_ALIAS, PROVIDER_EGRESS_PORT, egressProxyName, type NativeLoginEgress } from './native-login-egress.js';

/**
 * Native sign-in for a managed CLI (ADR 0015 decision 6b, ADR 0016 section 1a). The runner runs the
 * pinned CLI's own headless login inside a short-lived agent-image container bound to that one
 * connection's credential home and reaching only the provider's hosts. It relays exactly two values
 * to the operator, the provider's verification URL and the one-time user code, each matched against
 * a fixed per-CLI shape. The CLI's output is otherwise never stored, logged or returned, and the
 * token it obtains stays in the home, which the runner never reads.
 */

/**
 * How each pinned CLI signs in headlessly, read from the pinned release (docs/security-model.md
 * records the sources). Only a CLI with a device-code flow is listed:
 *
 * - Codex 0.178.0 `codex login --device-auth` prints, on stdout, `${issuer}/codex/device` with the
 *   default issuer `https://auth.openai.com` and a one-time code on the line after "Enter this
 *   one-time code", then polls the issuer for 15 minutes and writes its login to `CODEX_HOME`
 *   (codex-rs login/src/device_code_auth.rs and server.rs at rust-v0.178.0).
 * - Claude Code 2.1.348 offers no device-code flow in `claude auth login --help` or
 *   `claude setup-token --help`, and its binary asks for a code to be pasted back ("Paste code
 *   here") with a raw-mode TTY path. Relaying that would make the runner carry a sign-in code into
 *   the CLI, which needs its own decision, so its sign-in is reported `unsupported`.
 */
export interface NativeSignInFlow {
  /** The CLI argv after the binary. */
  readonly args: readonly string[];
  /** Extra environment for the CLI; the home and proxy variables are set by the launcher. */
  readonly homeEnv: string;
  /** The only verification address accepted from the CLI's output. */
  readonly verificationUrl: string;
  /** How long the CLI's own flow stays open. */
  readonly ttlMs: number;
}

export const NATIVE_SIGN_IN_FLOWS: Readonly<Partial<Record<ManagedCliRuntimeId, NativeSignInFlow>>> = Object.freeze({
  codex: Object.freeze({
    args: Object.freeze(['login', '--device-auth', '-c', 'cli_auth_credentials_store="file"']),
    homeEnv: 'CODEX_HOME',
    verificationUrl: 'https://auth.openai.com/codex/device',
    ttlMs: 15 * 60_000
  })
});

const MANAGED_CLI_BIN_DIR = '/opt/managed-cli-runtimes/node_modules/.bin';
const COMMANDS: Readonly<Record<ManagedCliRuntimeId, string>> = Object.freeze({ codex: 'codex', 'claude-code': 'claude' });
/** Lines longer than this are ignored rather than parsed: a prompt line is short. */
const MAX_LINE = 512;
/** The prompt must appear within this many output lines, or the flow is not the one this file knows. */
const MAX_PROMPT_LINES = 64;
const SIGN_IN_MARGIN_MS = 60_000;
/** A CLI that has not shown its prompt by then is not running the flow this file knows. */
const PROMPT_DEADLINE_MS = 60_000;
/** Finished sign-ins stay readable this long so a polling page sees the outcome. */
const RETAIN_FINISHED_MS = 10 * 60_000;
const MAX_TRACKED = 64;

// eslint-disable-next-line no-control-regex -- ANSI escape sequences are exactly what this strips
const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/gu;

/** One running login process. Only its stdout lines and exit are observed. */
export interface NativeSignInProcess {
  onLine(listener: (line: string) => void): void;
  readonly exited: Promise<{ code: number | null }>;
  stop(): Promise<void>;
}

export interface NativeSignInLaunchSpec {
  signInId: RuntimeAccountSignInId;
  runtime: ManagedCliRuntimeId;
  flow: NativeSignInFlow;
  homePath: string;
}

export interface NativeSignInLauncher {
  launch(spec: NativeSignInLaunchSpec): Promise<NativeSignInProcess>;
}

/**
 * Extracts the relayable values from one stdout line, given the previous meaningful line. Returns the
 * URL when the line is exactly the expected address, and the code when it follows the code prompt and
 * matches the strict user-code shape. Anything else is ignored.
 */
export function parseSignInLine(flow: NativeSignInFlow, line: string, previous: string): { url?: string; code?: string } {
  const text = line.replace(ANSI, '').trim();
  if (text.length === 0 || text.length > MAX_LINE) return {};
  if (text === flow.verificationUrl) return { url: text };
  if (/one-time code/iu.test(previous) && RuntimeAccountUserCodeSchema.safeParse(text).success) return { code: text };
  return {};
}

interface SignInRecord {
  view: RuntimeAccountSignInView;
  principalId: string;
  process?: NativeSignInProcess;
  timer?: NodeJS.Timeout;
}

export interface NativeSignInOutcomeSink {
  /** Called once when the CLI's own login finished successfully: the provider accepted the sign-in. */
  succeeded(principalId: string, connectionId: AccountConnectionId): void;
}

export interface NativeSignInManagerOptions {
  launcher: NativeSignInLauncher;
  outcome: NativeSignInOutcomeSink;
  now?: () => number;
  /** How long the CLI may take to show its prompt; tests shorten it. */
  promptDeadlineMs?: number;
}

function newSignInId(): RuntimeAccountSignInId {
  return `signin_${randomBytes(18).toString('base64url')}`;
}

function notFound(): HarnessError {
  return new HarnessError('NOT_FOUND', 'native sign-in was not found', 404, false);
}

/**
 * Tracks native sign-ins in memory: one in flight per connection, each bounded by the CLI's own
 * expiry. A runner restart ends every sign-in (the container is removed by the agent reconcile) and
 * the operator starts again, which is safe because nothing is replayed.
 */
export class NativeSignInManager {
  private readonly records = new Map<RuntimeAccountSignInId, SignInRecord>();
  private readonly launcher: NativeSignInLauncher;
  private readonly outcome: NativeSignInOutcomeSink;
  private readonly now: () => number;
  private readonly promptDeadlineMs: number;

  constructor(options: NativeSignInManagerOptions) {
    this.launcher = options.launcher;
    this.outcome = options.outcome;
    this.now = options.now ?? Date.now;
    this.promptDeadlineMs = options.promptDeadlineMs ?? PROMPT_DEADLINE_MS;
  }

  static flowFor(runtime: ManagedCliRuntimeId): NativeSignInFlow | undefined {
    return NATIVE_SIGN_IN_FLOWS[runtime];
  }

  /** Starts a sign-in into an already materialized home. A second start for the same connection returns the one in flight. */
  async start(principalId: string, connectionId: AccountConnectionId, runtime: ManagedCliRuntimeId, homePath: string): Promise<RuntimeAccountSignInView> {
    const flow = NATIVE_SIGN_IN_FLOWS[runtime];
    if (!flow) throw new HarnessError('NOT_SUPPORTED', `${runtime} has no headless sign-in this instance can run`, 400, false);
    this.prune();
    for (const record of this.records.values()) {
      if (record.principalId === principalId && record.view.connectionId === connectionId && !RUNTIME_ACCOUNT_SIGN_IN_TERMINAL_STATES.has(record.view.state)) {
        return record.view;
      }
    }
    if (this.records.size >= MAX_TRACKED) throw new HarnessError('LIMIT_EXCEEDED', 'too many native sign-ins are open; try again later', 429, true);
    const startedAt = this.now();
    const signInId = newSignInId();
    const record: SignInRecord = {
      principalId,
      view: RuntimeAccountSignInViewSchema.parse({
        signInId, connectionId, runtime, state: 'starting', verificationUrl: null, userCode: null, failure: null,
        startedAt, expiresAt: startedAt + flow.ttlMs, updatedAt: startedAt
      })
    };
    this.records.set(signInId, record);
    let process: NativeSignInProcess;
    try {
      process = await this.launcher.launch({ signInId, runtime, flow, homePath });
    } catch (error) {
      this.finish(record, 'failed', error instanceof HarnessError && error.code === 'DEPENDENCY_EGRESS_UNAVAILABLE' ? 'EGRESS_UNAVAILABLE' : 'CLI_UNAVAILABLE');
      return record.view;
    }
    record.process = process;
    if (RUNTIME_ACCOUNT_SIGN_IN_TERMINAL_STATES.has(record.view.state)) {
      // Cancelled while the container was starting.
      void process.stop().catch(() => undefined);
      return record.view;
    }
    record.timer = setTimeout(() => { this.end(record, 'expired', null); }, flow.ttlMs + SIGN_IN_MARGIN_MS);
    record.timer.unref?.();
    // A CLI that never shows the expected prompt would otherwise hold the sign-in open until expiry.
    const promptTimer = setTimeout(() => {
      if (record.view.state === 'starting') this.end(record, 'failed', 'PROMPT_UNRECOGNIZED');
    }, this.promptDeadlineMs);
    promptTimer.unref?.();
    void process.exited.then(() => clearTimeout(promptTimer), () => clearTimeout(promptTimer));
    let previous = '';
    let lines = 0;
    let url: string | undefined;
    let code: string | undefined;
    process.onLine((line) => {
      if (record.view.state !== 'starting') return;
      lines += 1;
      const found = parseSignInLine(flow, line, previous);
      url ??= found.url;
      code ??= found.code;
      const text = line.replace(ANSI, '').trim();
      if (text) previous = text.slice(0, MAX_LINE);
      if (url && code) {
        this.update(record, { state: 'awaiting_user', verificationUrl: url, userCode: code });
      } else if (lines > MAX_PROMPT_LINES) {
        this.end(record, 'failed', 'PROMPT_UNRECOGNIZED');
      }
    });
    void process.exited.then(({ code: exitCode }) => {
      if (RUNTIME_ACCOUNT_SIGN_IN_TERMINAL_STATES.has(record.view.state)) return;
      if (exitCode === 0 && record.view.state === 'awaiting_user') {
        try {
          this.outcome.succeeded(principalId, connectionId);
          this.finish(record, 'succeeded', null);
        } catch {
          // The connection was revoked or deleted while the operator signed in: the login is not kept.
          this.finish(record, 'failed', 'CONNECTION_ENDED');
        }
        return;
      }
      this.finish(record, 'failed', record.view.state === 'starting' ? 'PROMPT_UNRECOGNIZED' : 'PROVIDER_REFUSED');
    }, () => {
      this.finish(record, 'failed', 'CLI_UNAVAILABLE');
    });
    return record.view;
  }

  status(principalId: string, signInId: string): RuntimeAccountSignInView {
    const record = this.records.get(signInId as RuntimeAccountSignInId);
    if (!record || record.principalId !== principalId) throw notFound();
    return record.view;
  }

  cancel(principalId: string, signInId: string): RuntimeAccountSignInView {
    const record = this.records.get(signInId as RuntimeAccountSignInId);
    if (!record || record.principalId !== principalId) throw notFound();
    this.end(record, 'cancelled', null);
    return record.view;
  }

  /** The newest sign-in of each of the principal's connections, for the list view. */
  latest(principalId: string): RuntimeAccountSignInView[] {
    this.prune();
    const byConnection = new Map<string, RuntimeAccountSignInView>();
    for (const record of this.records.values()) {
      if (record.principalId !== principalId) continue;
      const current = byConnection.get(record.view.connectionId);
      if (!current || current.startedAt <= record.view.startedAt) byConnection.set(record.view.connectionId, record.view);
    }
    return [...byConnection.values()];
  }

  /** Ends every open sign-in of a revoked or deleted connection. */
  endConnection(principalId: string, connectionId: string): void {
    for (const record of this.records.values()) {
      if (record.principalId === principalId && record.view.connectionId === connectionId) this.end(record, 'failed', 'CONNECTION_ENDED');
    }
  }

  /** Stops every open sign-in, for runner shutdown. */
  async close(): Promise<void> {
    const open = [...this.records.values()].filter((record) => !RUNTIME_ACCOUNT_SIGN_IN_TERMINAL_STATES.has(record.view.state));
    for (const record of open) this.finish(record, 'failed', 'RUNNER_RESTARTED');
    await Promise.allSettled(open.map(async (record) => await record.process?.stop()));
  }

  private end(record: SignInRecord, state: RuntimeAccountSignInState, failure: RuntimeAccountSignInFailure | null): void {
    if (RUNTIME_ACCOUNT_SIGN_IN_TERMINAL_STATES.has(record.view.state)) return;
    this.finish(record, state, failure);
    void record.process?.stop().catch(() => undefined);
  }

  private finish(record: SignInRecord, state: RuntimeAccountSignInState, failure: RuntimeAccountSignInFailure | null): void {
    if (RUNTIME_ACCOUNT_SIGN_IN_TERMINAL_STATES.has(record.view.state)) return;
    if (record.timer) clearTimeout(record.timer);
    // A finished sign-in no longer shows its code: the code is single-use and only meant while open.
    this.update(record, { state, failure: state === 'failed' ? failure : null, verificationUrl: null, userCode: null });
  }

  private update(record: SignInRecord, patch: Partial<RuntimeAccountSignInView>): void {
    record.view = RuntimeAccountSignInViewSchema.parse({ ...record.view, ...patch, updatedAt: this.now() });
  }

  private prune(): void {
    const cutoff = this.now() - RETAIN_FINISHED_MS;
    for (const [id, record] of this.records) {
      if (RUNTIME_ACCOUNT_SIGN_IN_TERMINAL_STATES.has(record.view.state) && record.view.updatedAt < cutoff) this.records.delete(id);
    }
  }
}

/** The complete `docker run` argv of one sign-in container. */
export function signInContainerRunArgs(spec: NativeSignInLaunchSpec, names: { container: string; network: string }, image: string, instanceId: string): string[] {
  if (!spec.homePath.startsWith('/') || /[,\n\r\0]/u.test(spec.homePath)) {
    throw new HarnessError('INTERNAL_ERROR', 'native credential home path cannot be mounted', 500, false);
  }
  const proxy = `http://${PROVIDER_EGRESS_ALIAS}:${PROVIDER_EGRESS_PORT}`;
  return [
    'run', '--pull', 'never', '--name', names.container,
    // The agent container labels, so the runner's startup reconcile removes a sign-in a crash left behind.
    '--label', 'cloud-harness.agent-container=true',
    '--label', `cloud-harness.instance=${instanceId}`,
    '--label', 'cloud-harness.native-login=true',
    '--label', 'cloud-harness.native-signin=true',
    '--network', names.network,
    '--user', '10001:10001', '--read-only',
    '--tmpfs', '/tmp:rw,nosuid,nodev,noexec,size=16m',
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    '--pids-limit', '64', '--memory', '256m', '--memory-swap', '256m', '--cpus', '0.5',
    '--mount', `type=bind,source=${spec.homePath},target=${NATIVE_HOME_MOUNT}`,
    '--env', `${spec.flow.homeEnv}=${NATIVE_HOME_MOUNT}`,
    '--env', 'HOME=/tmp', '--env', 'NO_COLOR=1', '--env', 'PATH=/usr/local/bin:/usr/bin:/bin',
    '--env', `HTTPS_PROXY=${proxy}`, '--env', `https_proxy=${proxy}`, '--env', `HTTP_PROXY=${proxy}`, '--env', `http_proxy=${proxy}`,
    '--entrypoint', `${MANAGED_CLI_BIN_DIR}/${COMMANDS[spec.runtime]}`,
    image,
    ...spec.flow.args
  ];
}

/**
 * Runs a sign-in in the agent image on its own internal network whose only route out is an attested
 * provider egress proxy, exactly as a native-login run. A failed attestation fails closed.
 */
export class DockerNativeSignInLauncher implements NativeSignInLauncher {
  constructor(
    private readonly egress: NativeLoginEgress,
    private readonly image: string,
    private readonly instanceId: string
  ) {}

  async launch(spec: NativeSignInLaunchSpec): Promise<NativeSignInProcess> {
    const suffix = spec.signInId.slice(-16).toLowerCase().replace(/[^a-z0-9]/gu, 'x');
    const names = { container: `cloud-harness-signin-${suffix}`, network: `cloud-harness-signin-${suffix}` };
    const cleanup = async (): Promise<void> => {
      await runDocker(['rm', '--force', names.container], { timeoutMs: 30_000, maxBytes: 16_384 });
      await runDocker(['rm', '--force', egressProxyName(names.container)], { timeoutMs: 30_000, maxBytes: 16_384 });
      await runDocker(['network', 'rm', names.network], { timeoutMs: 30_000, maxBytes: 16_384 });
    };
    const network = await runDocker([
      'network', 'create', '--internal', '--driver', 'bridge',
      '--label', 'cloud-harness.agent-network=true',
      '--label', `cloud-harness.instance=${this.instanceId}`,
      names.network
    ], { timeoutMs: 30_000, maxBytes: 16_384 });
    if (network.exitCode !== 0) throw new HarnessError('UNAVAILABLE', 'sign-in network creation failed', 503, true);
    try {
      await this.egress.start({
        instanceId: this.instanceId, workspaceId: 'native-signin', agentId: spec.signInId,
        agentContainerName: names.container, egressNetwork: this.egress.networkName, image: this.image, runtime: spec.runtime
      }, names.network);
    } catch (error) {
      await cleanup();
      throw error;
    }
    const child = spawnDocker(signInContainerRunArgs(spec, names, this.image, this.instanceId));
    child.stdin.end();
    // stderr is drained and dropped: it is never parsed, stored or logged.
    child.stderr.resume();
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    let stopped: Promise<void> | undefined;
    const exited = new Promise<{ code: number | null }>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code) => resolve({ code }));
    });
    void exited.then(cleanup, cleanup).catch(() => undefined);
    return {
      onLine: (listener) => { lines.on('line', listener); },
      exited,
      stop: async () => {
        stopped ??= (async () => {
          child.kill('SIGTERM');
          await cleanup();
        })();
        await stopped;
      }
    };
  }
}
