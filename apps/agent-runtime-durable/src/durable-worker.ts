import { BACKGROUND_CONTEXT, withCancel, type Context } from '@earendil-works/chord/context';
import { createModels, type AssistantMessage, type Models } from '@earendil-works/pi-ai';
import {
  createRegistry,
  defineExtension,
  Harness,
  section,
  type Conversation,
  type ConversationView,
  type ConversationWatch,
  type ModelRef,
  type SettledSubmissionRecord
} from '@earendil-works/pi-durable';
import { DurableViewProjector, usageFromState, usageSince } from './events.js';
import { createGatewayProvider, GATEWAY_PROVIDER_ID } from './gateway-provider.js';
import {
  ZERO_USAGE,
  type DurableInputRecord,
  type DurableOutputRecord,
  type DurableStartRecord,
  type DurableWorker,
  type DurableWorkerIo,
  type TerminalState,
  type Usage
} from './protocol.js';
import { DurableToolBroker, ToolResultLimitError } from './proxy-tools.js';
import { RemoteStorage, StorageRpcError, type RemoteStorageOptions } from './remote-storage.js';
import { compactionPolicy, isGatewayLimitError, providerFailureReason, providerRetryPolicy } from './session-policy.js';

export const CONTROLLED_SYSTEM_PROMPT = [
  'You are a bounded coding agent.',
  'Use only the explicitly listed proxy tools. Never attempt remote Git, deployment, shell, task/session, skill/hook, worktree, or nested-agent operations.',
  'Repository operations execute in a separate validated workspace boundary. Keep responses concise and do not expose credentials.'
].join('\n');

const EXTENSION_NAME = 'cloud-harness-proxy';
const SHUTDOWN_STEP_MS = 5_000;
const MAX_PENDING_MESSAGES = 64;
const MAX_PENDING_MESSAGE_BYTES = 512 * 1024;
// Progress commits (a streaming answer, running tool output) are deferred by the engine: they reach
// storage, one round trip to the runner each, together with the next commit of the run or after
// PROGRESS_PERSIST_WITHIN_MS, so a crash loses at most about that much streamed content.
const PROGRESS_INTERVAL_MS = 500;
const PROGRESS_PERSIST_WITHIN_MS = 1_000;

export interface DurableWorkerOptions {
  /** Model access; defaults to a catalog holding only the gateway provider. Tests pass a faux provider. */
  readonly models?: Models;
  /** Model to run; defaults to the start record's model on the gateway provider. */
  readonly model?: ModelRef;
  readonly storage?: RemoteStorageOptions;
  /**
   * Minimum time between commits of a streaming response's partial message; defaults to
   * `PROGRESS_INTERVAL_MS`. Such a commit is stored once `PROGRESS_PERSIST_WITHIN_MS` passed without
   * another commit of the run, so how many land depends on how long the stream takes; a caller that
   * counts storage rows raises it past any stream to count only the commits every run makes.
   */
  readonly partialIntervalMs?: number;
}


function detailText(detail: unknown): string | undefined {
  if (typeof detail === 'string') return detail;
  if (detail && typeof detail === 'object' && 'message' in detail && typeof detail.message === 'string') return detail.message;
  return undefined;
}

/** Resolves within `ms`, whatever `promise` does; cleanup steps must not hold the terminal record hostage. */
async function bounded<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), ms);
        timer.unref();
      })
    ]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Runs one agent turn on a pi-durable Harness behind the same stdio contract as the default
 * worker: caller-safe events, proxied tool calls, usage and exactly one terminal record. Session
 * state lives in the runner, reached through storage RPC; this process holds no durable state.
 */
class DurableAgentWorker implements DurableWorker {
  readonly #io: DurableWorkerIo;
  readonly #start: DurableStartRecord;
  readonly #options: DurableWorkerOptions;
  readonly #completion = Promise.withResolvers<void>();
  readonly #storage: RemoteStorage;
  readonly #broker: DurableToolBroker;
  readonly #run: { readonly context: Context; readonly cancel: (reason?: unknown) => void };
  readonly #projector: DurableViewProjector;
  #deadline: NodeJS.Timeout | undefined;
  #harness: Harness | undefined;
  #root: Conversation | undefined;
  #watch: ConversationWatch | undefined;
  #sequence = 0;
  #baseline: Usage | undefined;
  #lastUsage: Usage = ZERO_USAGE;
  #pendingMessages: Array<Extract<DurableInputRecord, { type: 'message' }>> = [];
  #pendingMessageBytes = 0;
  #latestSubmission: Promise<unknown> | undefined;
  // Messages wait until the prompt is admitted, so they steer or follow it rather than precede it.
  #promptAdmitted = false;
  #stopping = false;
  #finished = false;

  constructor(io: DurableWorkerIo, start: DurableStartRecord, options: DurableWorkerOptions) {
    this.#io = io;
    this.#start = start;
    this.#options = options;
    this.#run = withCancel(BACKGROUND_CONTEXT);
    this.#projector = new DurableViewProjector(io.redactor, Math.max(1, Math.floor((start.limits.maxEventBytes - 192) / 6)));
    this.#storage = new RemoteStorage((record) => io.sendStorage(record), options.storage);
    this.#broker = new DurableToolBroker((record) => this.#emit(record), io.redactor, start.limits.maxToolResultBytes);
  }

  get completion(): Promise<void> {
    return this.#completion.promise;
  }

  begin(): void {
    this.#io.redactor.addSecret(this.#start.gateway.lease);
    this.#io.configureOutput(this.#start.limits);
    this.#deadline = setTimeout(() => void this.#stop('TIMED_OUT', 'agent deadline exceeded'), this.#start.limits.deadlineMs);
    this.#deadline.unref();
    void this.#execute();
  }

  receive(record: DurableInputRecord): void {
    // Storage answers keep flowing while the run shuts down: closing the session still uses them.
    if (record.type === 'storage_response') {
      this.#storage.accept(record);
      return;
    }
    if (this.#finished) throw new Error('protocol input received after terminal state');
    switch (record.type) {
      case 'tool_result':
        try {
          this.#broker.acceptResult(record);
        } catch (error) {
          if (!(error instanceof ToolResultLimitError)) throw error;
          void this.#stop('LIMIT_EXCEEDED', this.#io.redactor.error(error));
        }
        return;
      case 'tool_cancel':
        this.#broker.acceptCancel(record.requestId, record.reason);
        return;
      case 'message':
        this.#acceptMessage(record);
        return;
      case 'cancel':
        this.#receipt(record.requestId, 'acknowledged');
        void this.#stop('CANCELLED', record.reason ?? 'agent cancelled');
        return;
      case 'start':
        throw new Error('duplicate start record');
    }
  }

  interrupt(error: unknown): void {
    void this.#stop('INTERRUPTED', this.#io.redactor.error(error));
  }

  async #execute(): Promise<void> {
    const context = this.#run.context;
    try {
      if (this.#start.session !== undefined) throw new Error('the durable runtime keeps its own session and cannot replay a coding session');
      const harness = await this.#open(context);
      this.#harness = harness;
      void harness.closed.then((end) => {
        if (end.kind !== 'failed') return;
        // The runner refuses commits once the session store is over its size cap.
        if (this.#storage.lastError instanceof StorageRpcError && this.#storage.lastError.code === 'limit') {
          void this.#stop('LIMIT_EXCEEDED', 'agent session storage exceeded its size limit');
          return;
        }
        void this.#stop('INTERRUPTED', 'agent session storage failed');
      });
      if (this.#stopping) return;
      const root = await harness.root(context, {
        agent: {
          model: this.#options.model ?? { provider: GATEWAY_PROVIDER_ID, modelId: this.#start.model.id },
          thinkingLevel: this.#start.model.thinkingLevel ?? 'off'
        }
      });
      this.#root = root;
      this.#baseline = usageFromState(await harness.usage(context));
      // The first revision is the baseline: what a continued session holds already is history.
      const watch = await root.watch(context);
      this.#watch = watch;
      this.#projector.project(watch.value);
      watch.start(async (call) => {
        if (call.kind === 'value') await this.#onView(call.value);
      });
      if (this.#stopping) return;
      // A continuation opens its predecessor's session. A cancelled predecessor's unfinished tasks
      // are cancelled, never continued; any other predecessor's resume, and the new prompt follows.
      const resume = this.#start.durableResume;
      if (resume === 'abort') await root.abort(context);
      else if (resume === 'continue') harness.resume();
      if (this.#stopping) return;
      const submission = await root.submit({
        type: 'input', content: this.#start.prompt, requestId: this.#start.requestId, whenBusy: resume === undefined ? 'reject' : 'followUp'
      }, context);
      this.#promptAdmitted = true;
      this.#flushPendingMessages();
      let settled = await submission.wait(context);
      await root.waitForIdle(context);
      // A follow-up that started its own run decides the outcome once the conversation is idle.
      while (this.#latestSubmission) {
        const latest = this.#latestSubmission;
        this.#latestSubmission = undefined;
        const record = await latest;
        if (record && typeof record === 'object' && 'status' in record) settled = record as SettledSubmissionRecord;
        await root.waitForIdle(context);
      }
      if (this.#stopping) return;
      const outcome = await this.#outcome(harness, settled, context);
      await this.#finish(outcome.state, outcome.error);
    } catch (error) {
      if (!this.#stopping) await this.#finish('FAILED', this.#io.redactor.error(error));
    }
  }

  async #open(context: Context): Promise<Harness> {
    let models = this.#options.models;
    if (!models) {
      const catalog = createModels();
      catalog.setProvider(createGatewayProvider(this.#io.gatewayBaseUrl, this.#start, {
        current: () => ({ lease: this.#start.gateway.lease, agentId: this.#start.agentId, profile: this.#start.gateway.profile })
      }));
      models = catalog;
    }
    const registry = createRegistry();
    registry.install(defineExtension({
      name: EXTENSION_NAME,
      tools: this.#broker.createTools(this.#start.tools),
      sections: [section('cloud-harness-system', () => CONTROLLED_SYSTEM_PROMPT, { tag: false })]
    }));
    return await Harness.open(this.#storage, {
      models,
      registry,
      settings: {
        stream: providerRetryPolicy(this.#start.limits.deadlineMs),
        retry: { enabled: false, maxRetries: 0, baseDelayMs: 0 },
        // Background compaction would race the run's own requests for the same lease, so it stays off.
        compaction: { ...compactionPolicy(this.#start.model.contextWindow, this.#start.model.maxTokens), backgroundTokens: 0 },
        progress: {
          partialIntervalMs: this.#options.partialIntervalMs ?? PROGRESS_INTERVAL_MS,
          outputIntervalMs: PROGRESS_INTERVAL_MS,
          persistWithinMs: PROGRESS_PERSIST_WITHIN_MS
        }
      },
      onReport: () => undefined
    }, context);
  }

  async #outcome(harness: Harness, settled: SettledSubmissionRecord, context: Context): Promise<{ state: TerminalState; error?: string }> {
    if (settled.status === 'done' && settled.type === 'input') {
      const answer = await harness.commit((tx) => tx.entry(settled.answer), context);
      const message = answer?.model?.find((item): item is AssistantMessage => item.role === 'assistant');
      if (message?.stopReason === 'length') return { state: 'LIMIT_EXCEEDED', error: 'model output token limit exceeded' };
      return { state: 'SUCCEEDED' };
    }
    if (settled.status === 'unanswered') {
      const error = detailText(settled.detail) ?? `agent input was not answered: ${settled.reason}`;
      return isGatewayLimitError(error) ? { state: 'LIMIT_EXCEEDED', error } : { state: 'FAILED', error: providerFailureReason(error) };
    }
    return { state: 'FAILED', error: 'agent input settled without an answer' };
  }

  #acceptMessage(record: Extract<DurableInputRecord, { type: 'message' }>): void {
    if (this.#promptAdmitted) {
      this.#deliverMessage(record);
      return;
    }
    const bytes = Buffer.byteLength(record.text, 'utf8');
    if (this.#pendingMessages.length >= MAX_PENDING_MESSAGES || this.#pendingMessageBytes + bytes > MAX_PENDING_MESSAGE_BYTES) {
      throw new Error('pending message queue overflow');
    }
    this.#pendingMessages.push(record);
    this.#pendingMessageBytes += bytes;
  }

  #flushPendingMessages(): void {
    const messages = this.#pendingMessages;
    this.#pendingMessages = [];
    this.#pendingMessageBytes = 0;
    for (const record of messages) this.#deliverMessage(record);
  }

  #deliverMessage(record: Extract<DurableInputRecord, { type: 'message' }>): void {
    const root = this.#root;
    if (!root || this.#stopping) return;
    const context = this.#run.context;
    let admitted = false;
    const delivered = root.submit({ type: 'input', content: record.text, requestId: record.requestId, whenBusy: record.behavior }, context)
      .then(async (submission) => {
        // The session admitted the input; it is applied once the submission settles answered.
        admitted = true;
        this.#receipt(record.requestId, 'acknowledged');
        const settled = await submission.wait(context);
        // Only an answered input reached the model; any other settlement stays unproven.
        if (settled.status === 'done') this.#receipt(record.requestId, 'applied');
        return settled;
      });
    this.#latestSubmission = delivered.catch(async (error: unknown) => {
      // An input the session never admitted did not take effect; one it admitted stays unproven.
      if (!admitted) this.#receipt(record.requestId, 'rejected', 'the agent session could not take the message');
      await this.#stop('FAILED', this.#io.redactor.error(error));
      return undefined;
    });
  }

  async #onView(view: ConversationView): Promise<void> {
    if (this.#stopping) return;
    const { events, usageAfter } = this.#projector.project(view);
    for (const [index, projected] of events.entries()) {
      if (index === usageAfter) await this.#emitUsage();
      if (this.#stopping) return;
      this.#emit({ type: 'event', sequence: ++this.#sequence, event: projected });
    }
    if (usageAfter === events.length) await this.#emitUsage();
  }

  /** The run's usage so far, after the turn that just ended. */
  async #emitUsage(): Promise<void> {
    await this.#refreshUsage();
    if (!this.#stopping) this.#emit({ type: 'usage', sequence: ++this.#sequence, usage: this.#lastUsage });
  }

  async #refreshUsage(): Promise<void> {
    const harness = this.#harness;
    if (!harness || !this.#baseline) return;
    try {
      this.#lastUsage = usageSince(usageFromState(await harness.usage(this.#run.context)), this.#baseline);
    } catch {
      // The last known usage stays authoritative when the session can no longer be read.
    }
  }

  #receipt(requestId: string, state: 'acknowledged' | 'applied' | 'rejected', reason?: string): void {
    if (this.#stopping) return;
    this.#emit({ type: 'command_receipt', requestId, state, ...(reason === undefined ? {} : { reason }) });
  }

  #emit(record: DurableOutputRecord): void {
    try {
      void this.#io.emit(record).catch((error: unknown) => {
        void this.#stop('INTERRUPTED', this.#io.redactor.error(error));
      });
    } catch (error) {
      void this.#stop(this.#io.isOutputLimitError(error) ? 'LIMIT_EXCEEDED' : 'FAILED', this.#io.redactor.error(error));
    }
  }

  /** Ends the run early: tool calls are cancelled and the conversation aborted before the terminal record. */
  async #stop(state: TerminalState, reason: string): Promise<void> {
    if (this.#stopping) return;
    this.#stopping = true;
    this.#broker.cancelAll(reason);
    const root = this.#root;
    if (root) await bounded(root.abort(BACKGROUND_CONTEXT), SHUTDOWN_STEP_MS);
    this.#run.cancel(new Error(reason));
    await this.#finish(state, reason);
  }

  async #finish(state: TerminalState, error?: string): Promise<void> {
    if (this.#finished) return;
    this.#finished = true;
    this.#stopping = true;
    clearTimeout(this.#deadline);
    this.#broker.cancelAll(error ?? 'agent session ended');
    await bounded(this.#refreshUsage(), SHUTDOWN_STEP_MS);
    if (this.#watch) await bounded(this.#watch.stop(), SHUTDOWN_STEP_MS);
    if (this.#harness) await bounded(this.#harness.close(BACKGROUND_CONTEXT), SHUTDOWN_STEP_MS);
    this.#run.cancel(new Error('agent session ended'));
    this.#storage.shutdown(new Error('agent session ended'));
    try {
      await this.#io.terminal(state, this.#lastUsage, error ? this.#io.redactor.text(error, 4_096) : undefined);
      this.#completion.resolve();
    } catch (terminalError) {
      this.#completion.reject(terminalError);
    }
  }
}

/** Starts a durable agent run for a validated start record and returns the handle the entry point drives. */
export function runDurableWorker(io: DurableWorkerIo, start: DurableStartRecord, options: DurableWorkerOptions = {}): DurableWorker {
  const worker = new DurableAgentWorker(io, start, options);
  worker.begin();
  return worker;
}
