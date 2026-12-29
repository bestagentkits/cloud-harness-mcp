import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { ChatGptCredentialStore } from '../chatgpt-oauth/credential-store.js';
import { evaluateChatGptEligibility } from '../chatgpt-oauth/eligibility.js';
import { ChatGptPlanError } from '../chatgpt-oauth/errors.js';
import { CALLBACK_PATH, DEFAULT_CALLBACK_PORT, type FetchLike } from '../chatgpt-oauth/oauth.js';
import { ChatGptPlanService } from '../chatgpt-oauth/session.js';
import { loadRunnerConfigWithReadiness } from '../config.js';
import { SecretKeyring } from '../secret-keyring.js';

export const CHATGPT_USAGE = `Usage:
  cloud-harness chatgpt <status|connect|models|verify|disconnect> [--model <slug>] [--port <n>] [--manual] [--new-client]

Prototype: use your own ChatGPT plan from an instance running on your own computer.
connect --new-client replaces the stored client registration and account.
Off unless CHATGPT_OAUTH_ENABLED=true and CHATGPT_OAUTH_DEPLOYMENT=local. Not for hosted instances.
`;

const COMMANDS = ['status', 'connect', 'models', 'verify', 'disconnect'];
/** owner-bearer, the only eligible auth mode, has one owner. */
const PRINCIPAL = 'owner';
const CALLBACK_WAIT_MS = 10 * 60_000;

type Output = { out: (text: string) => void; err: (text: string) => void };
export type ChatGptCliDependencies = {
  openStore?: () => ChatGptCredentialStore;
  fetcher?: FetchLike;
  /** Returns the full URL the browser was redirected to. */
  readCallback?: typeof readCallback;
};

function openRunnerStore(): ChatGptCredentialStore {
  const { config } = loadRunnerConfigWithReadiness();
  if (!config.secretKeyring) throw new Error('SECRET_KEYRING is required to store ChatGPT tokens');
  return new ChatGptCredentialStore(
    join(dirname(config.stateDb), 'chatgpt-oauth.db'),
    new SecretKeyring(config.secretKeyring.activeVersion, config.secretKeyring.keys)
  );
}

export async function readCallback(redirectUri: string, manual: boolean, authorizationUrl: string, output: Output): Promise<string> {
  const instructions = `Open this URL in a browser on this computer and approve access:\n\n${authorizationUrl}\n\n`;
  if (manual) {
    output.out(instructions);
    const prompt = createInterface({ input: process.stdin, output: process.stderr });
    try {
      return (await prompt.question('Paste the full address the browser was sent to: ')).trim();
    } finally {
      prompt.close();
    }
  }
  const expected = new URL(redirectUri);
  const state = new URL(authorizationUrl).searchParams.get('state');
  return await new Promise<string>((resolve, reject) => {
    const server = createServer((request, response) => {
      // A target such as `//[` is not a URL; it gets the same 404 as any other stray request.
      const url = URL.parse(request.url ?? '/', expected.origin);
      // Only the redirect carrying this attempt's state ends the wait.
      const ours = url?.pathname === CALLBACK_PATH && url.searchParams.get('state') === state;
      response.writeHead(ours ? 200 : 404, { 'content-type': 'text/plain', 'cache-control': 'no-store', connection: 'close' });
      response.end(ours ? 'You can close this window and return to the terminal.\n' : 'Not found\n');
      if (!ours) return;
      clearTimeout(timer);
      server.close();
      resolve(url!.toString());
    });
    const timer = setTimeout(() => {
      server.close();
      reject(new ChatGptPlanError('authorization_expired', 'No sign-in callback arrived in time.'));
    }, CALLBACK_WAIT_MS);
    server.once('error', () => {
      clearTimeout(timer);
      reject(new ChatGptPlanError('authorization_invalid', `Cannot listen on ${expected.host}. Use --port or --manual.`));
    });
    server.listen(Number(expected.port), '127.0.0.1', () => output.out(instructions));
  });
}

export async function chatGptCommand(argv: readonly string[], output: Output, environment: NodeJS.ProcessEnv, dependencies: ChatGptCliDependencies = {}): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      strict: true,
      options: { model: { type: 'string' }, port: { type: 'string' }, manual: { type: 'boolean', default: false }, 'new-client': { type: 'boolean', default: false } }
    });
  } catch {
    output.err(CHATGPT_USAGE);
    return 2;
  }
  const [command, ...extra] = parsed.positionals;
  const port = Number(parsed.values.port ?? DEFAULT_CALLBACK_PORT);
  if (!command || extra.length > 0 || !COMMANDS.includes(command) || !Number.isInteger(port) || port < 1 || port > 65_535 ||
      (command === 'verify' && !parsed.values.model)) {
    output.err(CHATGPT_USAGE);
    return 2;
  }
  const eligibility = evaluateChatGptEligibility(environment);
  if (command !== 'disconnect' && !eligibility.eligible) {
    output.err(`chatgpt: disabled.\n${eligibility.reasons.map((reason) => `- ${reason}`).join('\n')}\n`);
    return 1;
  }

  let store: ChatGptCredentialStore | undefined;
  try {
    store = (dependencies.openStore ?? openRunnerStore)();
    const service = new ChatGptPlanService({ store, environment, ...(dependencies.fetcher ? { fetcher: dependencies.fetcher } : {}) });
    if (command === 'status') {
      const status = service.status(PRINCIPAL);
      output.out(`${status.state}${status.state === 'connected' ? ` (access token expires ${new Date(status.accessTokenExpiresAt).toISOString()})` : ''}\n`);
    } else if (command === 'connect') {
      const redirectUri = `http://127.0.0.1:${port}${CALLBACK_PATH}`;
      const attempt = service.startAuthorization(PRINCIPAL, redirectUri, { newClient: parsed.values['new-client'] });
      const callback = await (dependencies.readCallback ?? readCallback)(redirectUri, parsed.values.manual, attempt.authorizationUrl(), output);
      await service.completeAuthorization(PRINCIPAL, attempt, callback);
      output.out('Connected. Next: cloud-harness chatgpt models\n');
    } else if (command === 'models') {
      for (const model of await service.listModels(PRINCIPAL)) output.out(`${model.slug}\t${model.displayName}\n`);
    } else if (command === 'verify') {
      // One small streamed request with a tool that does nothing. The call is reported, never run.
      const result = await service.createResponse(PRINCIPAL, {
        model: parsed.values.model,
        instructions: 'Call the harness_ping tool once.',
        input: [{ role: 'user', content: 'ping' }],
        tools: [{ type: 'function', name: 'harness_ping', description: 'Does nothing.', strict: true,
          parameters: { type: 'object', properties: {}, required: [], additionalProperties: false } }]
      });
      const called = result.toolCalls.some((call) => call.name === 'harness_ping');
      const usage = result.usage ? `tokens in/out ${result.usage.inputTokens}/${result.usage.outputTokens}` : 'usage not reported';
      output.out(`stream completed; tool call ${called ? 'received' : 'NOT received'}; ${usage}\n`);
      return called ? 0 : 1;
    } else {
      const result = await service.disconnect(PRINCIPAL);
      output.out(!result.disconnected ? 'No account was connected.\n'
        : result.revocationConfirmed ? 'Disconnected and revoked.\n'
          : 'Local tokens cleared, but OpenAI did not confirm revocation. Disconnect the app in ChatGPT Settings.\n');
    }
    return 0;
  } catch (error) {
    const detail = error instanceof ChatGptPlanError
      ? ` [${[error.code, error.providerCode, error.status, error.requestId].filter(Boolean).join(' ')}]`
      : '';
    output.err(`chatgpt: ${error instanceof Error ? error.message : 'failed'}${detail}\n`);
    return 1;
  } finally {
    store?.close();
  }
}
