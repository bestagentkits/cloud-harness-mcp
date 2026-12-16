import { AgentWorker } from './agent-worker.js';
import { durableLoadFailure, EngineRouter, type EngineWorker } from './engine-selection.js';
import { InputRecordQueue, JsonlWriter, ProtocolError } from './jsonl.js';
import { BoundedOutput, OutputLimitError } from './output.js';
import { createPiSessionFactory } from './pi-session.js';
import type { StartRecord } from './protocol-schemas.js';
import { createRedactor } from './redaction.js';

const gatewayBaseUrl = process.env.AGENT_MODEL_GATEWAY_URL ?? 'http://model-gateway:3210/v1';
const decoder = new InputRecordQueue();
const writer = new JsonlWriter(process.stdout);
const output = new BoundedOutput(writer);
const ZERO_USAGE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0 };

// The durable engine and the managed CLI driver load only when a start record asks for them.
async function loadDurableEngine(start: StartRecord): Promise<EngineWorker> {
  const runtime = start.runtime;
  if (runtime === 'codex' || runtime === 'claude-code') {
    const { ManagedCliWorker } = await import('./managed-cli/managed-cli-worker.js');
    // The runner sets both only for a native-login run, whose container it gave the mounted login
    // and an egress proxy instead of a Model Gateway route.
    const nativeHome = process.env.AGENT_NATIVE_LOGIN_HOME;
    const proxyUrl = process.env.AGENT_EGRESS_PROXY_URL;
    const managed = new ManagedCliWorker({
      output, redactor: createRedactor(), gatewayBaseUrl,
      ...(nativeHome && proxyUrl ? { nativeLogin: { homeDir: nativeHome, proxyUrl } } : {})
    });
    managed.receive(start);
    return managed;
  }
  // The runner refuses this pairing before launch; a start record that still carries it fails here.
  const model = start.model;
  if (model.api === 'anthropic-messages') throw new Error('the Pi engines speak only the OpenAI APIs; this model profile uses the Anthropic Messages API');
  const { runDurableWorker } = await import('@cloud-harness/agent-runtime-durable');
  return runDurableWorker({
    gatewayBaseUrl,
    redactor: createRedactor(),
    configureOutput: (limits) => output.configure(limits),
    emit: (record) => output.emit(record),
    isOutputLimitError: (error) => error instanceof OutputLimitError,
    sendStorage: (record) => writer.write(record),
    terminal: (state, usage, error) => output.terminal(state, usage, error)
  }, { ...start, model: { ...model, api: model.api }, runtime });
}

const worker = new EngineRouter(
  new AgentWorker(output, createPiSessionFactory(gatewayBaseUrl)),
  loadDurableEngine,
  async (error) => {
    if (!output.terminalWritten) await output.terminal('FAILED', ZERO_USAGE, durableLoadFailure(error));
  }
);
let inputClosed = false;

function failInput(error: unknown): void {
  if (inputClosed) return;
  inputClosed = true;
  process.stdin.pause();
  worker.interrupt(error instanceof Error ? error : new ProtocolError('protocol input failed'));
}

process.stdin.on('data', (chunk: Buffer) => {
  if (inputClosed) return;
  try {
    decoder.feed(chunk);
    for (;;) {
      const record = decoder.shift();
      if (!record) break;
      worker.receive(record);
    }
  } catch (error) {
    failInput(error);
  }
});

process.stdin.on('end', () => {
  try {
    decoder.end();
    failInput(new ProtocolError('protocol input closed before terminal state'));
  } catch (error) {
    failInput(error);
  }
});

process.stdin.on('error', failInput);
process.once('SIGTERM', () => worker.interrupt(new Error('runtime received termination signal')));
process.once('SIGINT', () => worker.interrupt(new Error('runtime received interrupt signal')));
process.once('uncaughtException', failInput);
process.once('unhandledRejection', failInput);

void worker.completion.then(async () => {
  inputClosed = true;
  process.stdin.pause();
  await writer.close();
}).catch(() => {
  process.exitCode = 1;
  process.stdin.pause();
});
