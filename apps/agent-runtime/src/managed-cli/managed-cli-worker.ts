import { spawn as nodeSpawn, type ChildProcessWithoutNullStreams, type SpawnOptionsWithoutStdio } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { EngineWorker } from '../engine-selection.js';
import { ProtocolError } from '../jsonl.js';
import { OutputLimitError, type BoundedOutput } from '../output.js';
import { ProxyToolBroker, ToolResultLimitError } from '../proxy-tools.js';
import type { InputRecord, SafeEvent, StartRecord, TerminalState, Usage } from '../protocol-schemas.js';
import type { Redactor } from '../redaction.js';
import { isGatewayLimitError } from '../session-policy.js';
import { usageFromCliTokens, type CliEventTranslator, type CliTokenUsage, type CliTranslation } from './cli-events.js';
import { isManagedCliKind, MANAGED_CLI_DESCRIPTORS, type CliLaunch, type ManagedCliDescriptor } from './descriptors.js';
import { startGatewayRelay, type GatewayRelay } from './gateway-relay.js';
import { insideNativeHome, nativeCliLaunch, type NativeLoginOptions } from './native-login.js';
import { startToolBridge, type ToolBridge } from './tool-bridge.js';

const ZERO_TOKENS: CliTokenUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
/** A CLI event line longer than this ends the run; no supported event comes close. */
const MAX_CLI_LINE_BYTES = 4 * 1024 * 1024;
/** The tail of the CLI's standard error kept for a failure reason, redacted before use. */
const STDERR_TAIL_BYTES = 2_048;

export type CliSpawn = (command: string, args: readonly string[], options: SpawnOptionsWithoutStdio) => ChildProcessWithoutNullStreams;

export interface ManagedCliWorkerOptions {
  readonly output: BoundedOutput;
  readonly redactor: Redactor;
  /** The Model Gateway base URL ending in `/v1`. */
  readonly gatewayBaseUrl: string;
  /** Where run-private directories are made; the agent container's writable tmpfs in production. */
  readonly tmpRoot?: string;
  /** How long a cancelled CLI's process group gets between SIGTERM and SIGKILL. */
  readonly killGraceMs?: number;
  readonly spawn?: CliSpawn;
  /** Rewrites the CLI invocation; tests use it to run a fake CLI fixture instead of the real one. */
  readonly resolveLaunch?: (launch: CliLaunch) => CliLaunch;
  /** The command that starts the harness MCP tool server; defaults to this runtime's entry point. */
  readonly toolServer?: { readonly command: string; readonly args: readonly string[] };
  /**
   * Present only when the runner started this container for a native-login run: the CLI uses the
   * mounted login and the provider egress proxy, and no Model Gateway relay is started.
   */
  readonly nativeLogin?: NativeLoginOptions | undefined;
}

/**
 * Runs one bounded noninteractive managed CLI turn for a start record (ADR 0015 decision 7). The
 * CLI's JSON events are translated into runner records here, inside the agent container, so the
 * runner reads the same record format from every engine. The CLI reaches the model only through a
 * loopback relay to the Model Gateway and the workspace only through the harness tool bridge.
 *
 * Cancellation, the deadline and an output limit terminate the CLI's whole process group. A run
 * the runner interrupts is not resumed or replayed: the next agent is a fresh run.
 */
export class ManagedCliWorker implements EngineWorker {
  readonly #options: ManagedCliWorkerOptions;
  readonly #completion = Promise.withResolvers<void>();
  #start: StartRecord | undefined;
  #descriptor: ManagedCliDescriptor | undefined;
  #broker: ProxyToolBroker | undefined;
  #translator: CliEventTranslator | undefined;
  #child: ChildProcessWithoutNullStreams | undefined;
  #childClosed: Promise<void> | undefined;
  #relay: GatewayRelay | undefined;
  #bridge: ToolBridge | undefined;
  #runDir: string | undefined;
  #deadline: NodeJS.Timeout | undefined;
  #sequence = 0;
  #tokens: CliTokenUsage = ZERO_TOKENS;
  #result: Extract<CliTranslation, { kind: 'result' }> | undefined;
  /** The CLI's documented usage-limit event said the account's included usage is exhausted. */
  #quotaExhausted = false;
  #stderrTail = '';
  #terminating = false;
  #finalizing = false;
  #messageNoticeSent = false;

  constructor(options: ManagedCliWorkerOptions) {
    this.#options = options;
  }

  get completion(): Promise<void> {
    return this.#completion.promise;
  }

  receive(record: InputRecord): void {
    if (this.#finalizing || this.#output().terminalWritten) throw new ProtocolError('protocol input received after terminal state');
    if (!this.#start) {
      if (record.type !== 'start') throw new ProtocolError('first protocol record must be start');
      this.#start = record;
      void this.#begin(record);
      return;
    }
    switch (record.type) {
      case 'start':
        throw new ProtocolError('duplicate start record');
      case 'storage_response':
        throw new ProtocolError('storage response received by an engine without remote storage');
      case 'tool_result':
        if (!this.#broker) throw new ProtocolError('tool result received before session initialization');
        try {
          this.#broker.acceptResult(record);
        } catch (error) {
          if (!(error instanceof ToolResultLimitError)) throw error;
          void this.#terminate('LIMIT_EXCEEDED', this.#options.redactor.error(error));
        }
        return;
      case 'tool_cancel':
        if (!this.#broker) throw new ProtocolError('tool cancellation received before session initialization');
        this.#broker.acceptCancel(record.requestId, record.reason);
        return;
      case 'message':
        // A noninteractive turn takes its whole task at start; later messages are not delivered.
        if (!this.#messageNoticeSent) {
          this.#messageNoticeSent = true;
          this.#emitEvent({ kind: 'notice', message: `${this.#descriptor?.displayName ?? 'this runtime'} runs one noninteractive turn; steering and follow-up messages are not delivered` });
        }
        this.#emit({ type: 'command_receipt', requestId: record.requestId, state: 'rejected', reason: 'this runtime runs one noninteractive turn and does not deliver messages' });
        return;
      case 'cancel':
        this.#emit({ type: 'command_receipt', requestId: record.requestId, state: 'acknowledged' });
        void this.#terminate('CANCELLED', record.reason ?? 'agent cancelled');
        return;
    }
  }

  interrupt(error: unknown): void {
    void this.#terminate('INTERRUPTED', this.#options.redactor.error(error));
  }

  #output(): BoundedOutput {
    return this.#options.output;
  }

  async #begin(start: StartRecord): Promise<void> {
    const { redactor } = this.#options;
    redactor.addSecret(start.gateway.lease);
    try {
      this.#output().configure(start.limits);
    } catch (error) {
      await this.#finish('FAILED', redactor.error(error));
      return;
    }
    if (!isManagedCliKind(start.runtime)) {
      await this.#finish('FAILED', 'the start record names no managed CLI runtime');
      return;
    }
    const descriptor = MANAGED_CLI_DESCRIPTORS[start.runtime];
    this.#descriptor = descriptor;
    const native = this.#options.nativeLogin;
    if (native === undefined && (descriptor.gatewayPath === undefined || descriptor.modelApi !== start.model.api)) {
      await this.#finish('FAILED', `${descriptor.displayName} cannot use this model profile through the Model Gateway`);
      return;
    }
    this.#deadline = setTimeout(() => void this.#terminate('TIMED_OUT', 'agent deadline exceeded'), start.limits.deadlineMs);
    this.#deadline.unref();
    this.#broker = new ProxyToolBroker((record) => this.#emit(record), redactor, start.limits.maxToolResultBytes);
    this.#translator = descriptor.translator({ nativeLogin: this.#options.nativeLogin !== undefined });
    try {
      const runDir = await mkdtemp(join(this.#options.tmpRoot ?? tmpdir(), 'managed-cli-'));
      this.#runDir = runDir;
      const homeDir = join(runDir, 'home');
      const workDir = join(runDir, 'work');
      await mkdir(homeDir, { mode: 0o700 });
      await mkdir(workDir, { mode: 0o700 });
      const relayKey = randomBytes(32).toString('base64url');
      redactor.addSecret(relayKey);
      // A native-login run never reaches the Model Gateway: its container has no route to it.
      if (native === undefined && descriptor.gatewayPath !== undefined) {
        this.#relay = await startGatewayRelay({
          gatewayBaseUrl: this.#options.gatewayBaseUrl,
          path: descriptor.gatewayPath,
          relayKey,
          profile: start.gateway.profile,
          agentId: start.agentId,
          lease: start.gateway.lease
        });
      }
      // A run-private Unix socket in the agent container; a named pipe where Node has no Unix sockets.
      const socketPath = process.platform === 'win32' ? `\\\\.\\pipe\\cloud-harness-tools-${randomBytes(12).toString('hex')}` : join(runDir, 'tools.sock');
      this.#bridge = await startToolBridge({
        socketPath,
        broker: this.#broker,
        operations: start.tools,
        redactor,
        observer: {
          started: (toolCallId, name) => this.#emitEvent({ kind: 'tool', phase: 'started', toolCallId, name }),
          ended: (toolCallId, name, isError) => this.#emitEvent({ kind: 'tool', phase: 'ended', toolCallId, name, isError })
        }
      });
      const toolServer = this.#options.toolServer ?? { command: process.execPath, args: [fileURLToPath(new URL('./tool-server-entry.js', import.meta.url))] };
      const toolServerSpec = { command: toolServer.command, args: toolServer.args, env: { CLOUD_HARNESS_TOOL_SOCKET: socketPath } };
      const relay = this.#relay;
      let launch: CliLaunch;
      if (native !== undefined) launch = nativeCliLaunch(descriptor.kind, { start, toolServer: toolServerSpec, workDir, runHome: homeDir, native });
      else if (relay !== undefined) launch = descriptor.launch({ start, relayBaseUrl: relay.baseUrl, relayKey, toolServer: toolServerSpec, workDir, homeDir });
      else throw new Error('the Model Gateway relay did not start');
      launch = this.#options.resolveLaunch?.(launch) ?? launch;
      for (const file of launch.files) {
        // The run's own files never land in the mounted login, where a later run would find them.
        if (native !== undefined && insideNativeHome(native.homeDir, file.path)) throw new Error('a run file would be written into the credential home');
        await writeFile(file.path, file.content, { mode: 0o600 });
      }
      if (this.#terminating || this.#finalizing) {
        // Ended while starting: release what was opened after the run finished.
        await Promise.allSettled([this.#bridge.close(), this.#relay?.close(), rm(runDir, { recursive: true, force: true })]);
        return;
      }
      this.#launch(launch, workDir);
    } catch (error) {
      await this.#terminate('FAILED', `${descriptor.displayName} could not start: ${redactor.error(error)}`);
    }
  }

  #launch(launch: CliLaunch, cwd: string): void {
    const spawn = this.#options.spawn ?? (nodeSpawn as CliSpawn);
    // Its own process group, so cancellation reaches every process the CLI started.
    const child = spawn(launch.command, launch.args, { cwd, env: { ...launch.env }, detached: process.platform !== 'win32', windowsHide: true });
    this.#child = child;
    // When the CLI itself exits, anything it left in its process group is ended too: its output
    // already sits in the pipe, and a leftover child must neither outlive the run nor hold the
    // pipe open and delay the run's end.
    child.once('exit', () => this.#signalGroup(child, 'SIGKILL'));
    this.#childClosed = new Promise<void>((resolve) => {
      child.once('close', (code, signal) => {
        resolve();
        void this.#onExit(code, signal);
      });
    });
    child.once('error', (error) => void this.#terminate('FAILED', `${this.#descriptor?.displayName ?? 'the CLI'} could not start: ${this.#options.redactor.error(error)}`));
    let pending: Buffer = Buffer.alloc(0);
    child.stdout.on('data', (chunk: Buffer) => {
      pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
      for (let newline = pending.indexOf(0x0a); newline >= 0; newline = pending.indexOf(0x0a)) {
        const line = pending.subarray(0, newline).toString('utf8').trim();
        pending = pending.subarray(newline + 1);
        if (line.length > 0) this.#onLine(line);
      }
      if (pending.length > MAX_CLI_LINE_BYTES) void this.#terminate('FAILED', 'the CLI wrote an event line over the size limit');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      this.#stderrTail = (this.#stderrTail + chunk.toString('utf8')).slice(-STDERR_TAIL_BYTES);
    });
    child.stdin.on('error', () => { /* A CLI that exits before reading its prompt reports through its exit. */ });
    child.stdin.end(launch.stdin);
  }

  #onLine(line: string): void {
    if (this.#terminating || this.#finalizing) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return; // Not an event line; the CLI's human output is never forwarded.
    }
    for (const translation of this.#translator?.translate(parsed) ?? []) {
      switch (translation.kind) {
        case 'event':
          if (translation.event.kind === 'lifecycle' && translation.event.errorClass === 'quota_exhausted') this.#quotaExhausted = true;
          this.#emitEvent(translation.event);
          break;
        case 'usage':
          this.#tokens = translation.usage;
          this.#emit({ type: 'usage', sequence: ++this.#sequence, usage: this.#usage() });
          break;
        case 'result':
          this.#result = translation;
          break;
      }
    }
  }

  async #onExit(code: number | null, signal: NodeJS.Signals | null): Promise<void> {
    if (this.#terminating || this.#finalizing) return;
    const result = this.#result;
    if (result?.ok && code === 0) {
      await this.#finish('SUCCEEDED');
      return;
    }
    const name = this.#descriptor?.displayName ?? 'the CLI';
    // A signed-in CLI's own error text could echo its login, which no redactor here knows, so a
    // native-login run reports only a fixed reason.
    const native = this.#options.nativeLogin !== undefined;
    const reason = native
      ? this.#quotaExhausted
        ? `${name} reported that the account's included usage is exhausted`
        : `${name} ${result && !result.ok ? 'reported a failure' : `exited ${signal ? `on ${signal}` : `with code ${String(code)}`}`}`
      : result && !result.ok
        ? result.error ?? `${name} reported a failure`
        : `${name} exited ${signal ? `on ${signal}` : `with code ${String(code)}`}${this.#stderrTail.trim() ? `: ${this.#stderrTail.trim()}` : ''}`;
    // The provider's spent usage is not the harness budget, whatever the CLI's text says.
    const limited = !this.#quotaExhausted && (result?.errorClass === 'budget' || isGatewayLimitError(reason));
    await this.#finish(limited ? 'LIMIT_EXCEEDED' : 'FAILED', reason);
  }

  #emitEvent(event: SafeEvent): void {
    const start = this.#start;
    if (!start || this.#finalizing) return;
    if (event.kind === 'text_delta') {
      for (const piece of splitUtf8(this.#options.redactor.text(event.text, start.limits.maxOutputBytes), Math.max(1, Math.floor((start.limits.maxEventBytes - 192) / 6)))) {
        this.#emit({ type: 'event', sequence: ++this.#sequence, event: { kind: 'text_delta', text: piece } });
      }
      return;
    }
    this.#emit({ type: 'event', sequence: ++this.#sequence, event });
  }

  #emit(record: Parameters<BoundedOutput['emit']>[0]): void {
    if (this.#finalizing) return;
    try {
      void this.#output().emit(record).catch((error: unknown) => void this.#terminate('INTERRUPTED', this.#options.redactor.error(error)));
    } catch (error) {
      void this.#terminate(error instanceof OutputLimitError ? 'LIMIT_EXCEEDED' : 'FAILED', this.#options.redactor.error(error));
    }
  }

  async #terminate(state: TerminalState, reason: string): Promise<void> {
    if (this.#terminating || this.#finalizing) return;
    this.#terminating = true;
    this.#broker?.cancelAll(reason);
    await this.#killProcessTree();
    await this.#finish(state, reason);
  }

  /** SIGTERM to the CLI's process group, then SIGKILL after the grace period if it is still running. */
  async #killProcessTree(): Promise<void> {
    const child = this.#child;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const signal = (name: NodeJS.Signals) => this.#signalGroup(child, name);
    signal('SIGTERM');
    const grace = this.#options.killGraceMs ?? 2_000;
    const closed = this.#childClosed ?? Promise.resolve();
    const timer = new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), grace).unref());
    if (await Promise.race([closed.then(() => 'closed' as const), timer]) === 'timeout') {
      signal('SIGKILL');
      await Promise.race([closed, new Promise<void>((resolve) => setTimeout(resolve, 1_000).unref())]);
    }
  }

  /** Signals the CLI's process group; on win32, where there are no groups, the CLI process. */
  #signalGroup(child: ChildProcessWithoutNullStreams, name: NodeJS.Signals): void {
    try {
      if (process.platform !== 'win32' && child.pid !== undefined) process.kill(-child.pid, name);
      else if (child.exitCode === null && child.signalCode === null) child.kill(name);
    } catch {
      // The group is already gone.
    }
  }

  #usage(): Usage {
    return usageFromCliTokens(this.#tokens, this.#start?.model.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  }

  async #finish(state: TerminalState, error?: string): Promise<void> {
    if (this.#finalizing) return;
    this.#finalizing = true;
    clearTimeout(this.#deadline);
    this.#broker?.cancelAll(error ?? 'agent session ended');
    await Promise.allSettled([this.#bridge?.close(), this.#relay?.close()]);
    if (this.#runDir) await rm(this.#runDir, { recursive: true, force: true }).catch(() => undefined);
    try {
      await this.#output().terminal(state, this.#usage(), error ? this.#options.redactor.text(error, 4_096) : undefined);
      this.#completion.resolve();
    } catch (terminalError) {
      this.#completion.reject(terminalError);
    }
  }
}

/** Splits text into pieces of at most `maxBytes` UTF-8 bytes without breaking a character. */
export function splitUtf8(text: string, maxBytes: number): string[] {
  const pieces: string[] = [];
  let current = '';
  let bytes = 0;
  for (const character of text) {
    const size = Buffer.byteLength(character, 'utf8');
    if (bytes + size > maxBytes && current.length > 0) {
      pieces.push(current);
      current = '';
      bytes = 0;
    }
    current += character;
    bytes += size;
  }
  if (current.length > 0) pieces.push(current);
  return pieces;
}
