import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { HarnessError, RuntimeAccountFlagsSchema } from '@cloud-harness/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CredentialBroker } from '../src/credential-broker.js';
import { ModelProfileStateRepository } from '../src/model-profile-state-repository.js';
import {
  NATIVE_SIGN_IN_FLOWS,
  NativeSignInManager,
  parseSignInLine,
  signInContainerRunArgs,
  type NativeSignInLaunchSpec,
  type NativeSignInLauncher,
  type NativeSignInProcess
} from '../src/native-signin.js';
import { RuntimeAccountConnectionStore } from '../src/runtime-account-connection-store.js';
import { RuntimeAccountService, signInSucceeded } from '../src/runtime-account-service.js';
import { SecretKeyring } from '../src/secret-keyring.js';
import { StateStore } from '../src/state-store.js';

const API_KEY = 'sk-runtime-account-service-never-return-me';
// What a real provider token in the CLI's output would look like; it must never reach a view.
const TOKEN_LINE = 'eyJhbGciOiJSUzI1NiJ9.token-material-never-relay-me';
const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    try { await cleanup(); } catch { /* ignore cleanup error */ }
  }
});

/**
 * A fake Codex CLI: a real child process printing the pinned 0.178.0 device-code prompt (colour codes
 * included), then waiting for one stdin line that decides its exit, as the provider's answer would.
 */
const FAKE_CODEX = String.raw`
const url = process.env.FAKE_URL;
process.stdout.write('\nWelcome to Codex [v\x1b[90m0.178.0\x1b[0m]\n\x1b[90mOpenAI\'s command-line coding agent\x1b[0m\n');
process.stdout.write('\nFollow these steps to sign in with ChatGPT using device code authorization:\n');
process.stdout.write('\n1. Open this link in your browser and sign in to your account\n   \x1b[94m' + url + '\x1b[0m\n');
process.stdout.write('\n2. Enter this one-time code \x1b[90m(expires in 15 minutes)\x1b[0m\n   \x1b[94mABCD-12345\x1b[0m\n');
process.stdout.write('${TOKEN_LINE}\n');
process.stdin.setEncoding('utf8');
process.stdin.once('data', (line) => process.exit(line.trim() === 'ok' ? 0 : 1));
`;

class FakeCliLauncher implements NativeSignInLauncher {
  readonly launched: NativeSignInLaunchSpec[] = [];
  readonly children: Array<{ finish(outcome: 'ok' | 'fail'): void; stopped: boolean }> = [];
  failLaunch?: HarnessError;

  constructor(private readonly url = 'https://auth.openai.com/codex/device') {}

  async launch(spec: NativeSignInLaunchSpec): Promise<NativeSignInProcess> {
    this.launched.push(spec);
    if (this.failLaunch) throw this.failLaunch;
    const child = spawn(process.execPath, ['-e', FAKE_CODEX], { env: { ...process.env, FAKE_URL: this.url }, stdio: ['pipe', 'pipe', 'ignore'] });
    const handle = { stopped: false, finish: (outcome: 'ok' | 'fail') => { child.stdin.write(`${outcome}\n`); } };
    this.children.push(handle);
    const exited = new Promise<{ code: number | null }>((resolve) => child.once('close', (code) => resolve({ code })));
    cleanups.push(async () => { child.kill(); await exited; });
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    return {
      onLine: (listener) => { lines.on('line', listener); },
      exited,
      stop: async () => { handle.stopped = true; child.kill(); await exited; }
    };
  }
}

function setup(options: { codexNative?: boolean; launcher?: FakeCliLauncher; promptDeadlineMs?: number } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'runtime-account-service-'));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const store = new StateStore(join(directory, 'state.sqlite'));
  cleanups.push(() => store.close());
  const keyring = new SecretKeyring(1, [{ version: 1, key: randomBytes(32) }]);
  const models = new ModelProfileStateRepository(store.database, keyring);
  const owner = store.resolvePrincipal({ kind: 'owner', ownerId: 'user-1' });
  const other = store.resolvePrincipal({ kind: 'owner', ownerId: 'user-2' });
  const connections = new RuntimeAccountConnectionStore(store.database, models);
  const flags = RuntimeAccountFlagsSchema.parse(options.codexNative ? { nativeSubscriptionAuth: { codex: true } } : {});
  const broker = new CredentialBroker({ connections, credentials: models, nativeHomeRoot: join(directory, 'homes'), flags });
  const launcher = options.launcher ?? new FakeCliLauncher();
  const signIn = options.codexNative
    ? new NativeSignInManager({ launcher, promptDeadlineMs: options.promptDeadlineMs, outcome: { succeeded: (principalId, connectionId) => { signInSucceeded(connections, broker, principalId, connectionId); } } })
    : undefined;
  const service = new RuntimeAccountService({ connections, broker, credentials: models, flags, signIn });
  cleanups.push(async () => await service.close());
  return { store, models, owner, other, connections, broker, service, launcher };
}

async function captureError(run: () => unknown): Promise<HarnessError> {
  try {
    await run();
  } catch (error) {
    return error as HarnessError;
  }
  throw new Error('expected an error');
}

async function waitFor<T>(read: () => T, done: (value: T) => boolean): Promise<T> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const value = read();
    if (done(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('condition not reached');
}

describe('runtime account service: API-key accounts', () => {
  it('creates an account on a stored credential and never returns the key or the owner', async () => {
    const context = setup();
    const credential = context.models.createCredential(context.owner, { label: 'OpenAI', provider: 'openai', apiKey: API_KEY });
    const account = context.service.create(context.owner, { authMode: 'api-key', credentialId: credential.id, runtimeKinds: ['codex'], displayLabel: 'Work key' });
    expect(account).toMatchObject({ provider: 'openai', authMode: 'api-key', credentialId: credential.id, status: 'active', grantRevision: 1 });
    const listed = context.service.dashboardList(context.owner);
    const serialized = JSON.stringify(listed);
    expect(serialized).not.toContain(API_KEY);
    expect(serialized).not.toContain('user-1');
    expect(serialized).not.toContain('ownership');
    expect(listed.accounts).toHaveLength(1);
    expect(listed.nativeSignIn).toEqual({ codex: 'disabled', 'claude-code': 'unsupported' });
  });

  it('refuses a raw key, another owner\'s credential and an unknown field', async () => {
    const context = setup();
    const theirs = context.models.createCredential(context.other, { label: 'Theirs', provider: 'openai', apiKey: API_KEY });
    expect((await captureError(() => context.service.create(context.owner, {
      authMode: 'api-key', credentialId: theirs.id, runtimeKinds: ['codex'], displayLabel: 'Borrowed'
    }))).code).toBe('INVALID_INPUT');
    expect(() => context.service.create(context.owner, {
      authMode: 'api-key', credentialId: theirs.id, runtimeKinds: ['codex'], displayLabel: 'Raw', apiKey: API_KEY
    })).toThrow();
  });

  it('scopes list, revoke and delete to the owner and fences them on the grant revision', async () => {
    const context = setup();
    const credential = context.models.createCredential(context.owner, { label: 'OpenAI', provider: 'openai', apiKey: API_KEY });
    const account = context.service.create(context.owner, { authMode: 'api-key', credentialId: credential.id, runtimeKinds: ['codex'], displayLabel: 'Work key' });
    const ref = { connectionId: account.connectionId, expectedGrantRevision: account.grantRevision };
    expect(context.service.list(context.other).accounts).toEqual([]);
    expect((await captureError(() => context.service.revoke(context.other, ref))).code).toBe('NOT_FOUND');
    expect((await captureError(() => context.service.delete(context.other, ref))).code).toBe('NOT_FOUND');
    expect((await captureError(() => context.service.revoke(context.owner, { ...ref, expectedGrantRevision: 9 }))).code).toBe('CONFLICT');
    const ended: string[] = [];
    context.broker.onConnectionEnded((_principal, connectionId) => ended.push(connectionId));
    const revoked = context.service.revoke(context.owner, ref);
    expect(revoked.account).toMatchObject({ status: 'revoked', grantRevision: 2 });
    expect(ended).toEqual([account.connectionId]);
    expect(context.service.delete(context.owner, { connectionId: account.connectionId, expectedGrantRevision: 2 })).toEqual({ deleted: true });
    expect(context.service.list(context.owner).accounts).toEqual([]);
  });

  it('filters the MCP listing by runtime kind', () => {
    const context = setup();
    const credential = context.models.createCredential(context.owner, { label: 'OpenAI', provider: 'openai', apiKey: API_KEY });
    context.service.create(context.owner, { authMode: 'api-key', credentialId: credential.id, runtimeKinds: ['codex'], displayLabel: 'Codex key' });
    expect(context.service.list(context.owner, { runtime: 'codex' }).accounts).toHaveLength(1);
    expect(context.service.list(context.owner, { runtime: 'claude-code' }).accounts).toHaveLength(0);
  });
});

describe('runtime account service: native sign-in', () => {
  it('refuses a native account while the owner flag is off, and Claude Code as unsupported', async () => {
    const off = setup();
    expect((await captureError(() => off.service.create(off.owner, { authMode: 'native-subscription', runtime: 'codex', displayLabel: 'Plus' }))).code).toBe('FEATURE_DISABLED');
    const on = setup({ codexNative: true });
    expect(on.service.nativeSignIn()).toEqual({ codex: 'available', 'claude-code': 'unsupported' });
    expect((await captureError(() => on.service.create(on.owner, { authMode: 'native-subscription', runtime: 'claude-code', displayLabel: 'Max' }))).code).toBe('NOT_SUPPORTED');
  });

  it('relays only the verification URL and code from the fake CLI and marks the account active on success', async () => {
    const context = setup({ codexNative: true });
    const account = context.service.create(context.owner, { authMode: 'native-subscription', runtime: 'codex', displayLabel: 'ChatGPT Plus' });
    expect(account).toMatchObject({ provider: 'openai', status: 'auth_required', credentialId: null });
    const started = await context.service.startSignIn(context.owner, { connectionId: account.connectionId });
    expect(context.launcher.launched).toHaveLength(1);
    expect(context.launcher.launched[0]).toMatchObject({ runtime: 'codex' });
    expect(context.launcher.launched[0]!.homePath).toContain(account.connectionId);
    const waiting = await waitFor(() => context.service.signInStatus(context.owner, { signInId: started.signInId }), (view) => view.state !== 'starting');
    expect(waiting).toMatchObject({ state: 'awaiting_user', verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'ABCD-12345' });
    expect(JSON.stringify(waiting)).not.toContain(TOKEN_LINE);
    // A second start while one is open returns the same sign-in instead of a second container.
    expect((await context.service.startSignIn(context.owner, { connectionId: account.connectionId })).signInId).toBe(started.signInId);
    expect(context.launcher.launched).toHaveLength(1);
    expect((await captureError(() => context.service.signInStatus(context.other, { signInId: started.signInId }))).code).toBe('NOT_FOUND');
    expect((await captureError(() => context.service.cancelSignIn(context.other, { signInId: started.signInId }))).code).toBe('NOT_FOUND');
    expect((await captureError(() => context.service.startSignIn(context.other, { connectionId: account.connectionId }))).code).toBe('NOT_FOUND');

    context.launcher.children[0]!.finish('ok');
    const done = await waitFor(() => context.service.signInStatus(context.owner, { signInId: started.signInId }), (view) => view.state !== 'awaiting_user');
    expect(done).toMatchObject({ state: 'succeeded', verificationUrl: null, userCode: null, failure: null });
    expect(context.service.list(context.owner).accounts[0]).toMatchObject({ status: 'active' });
    expect(context.service.dashboardList(context.owner).signIns).toHaveLength(1);
  });

  it('fails a sign-in the provider refused and leaves the account signed out', async () => {
    const context = setup({ codexNative: true });
    const account = context.service.create(context.owner, { authMode: 'native-subscription', runtime: 'codex', displayLabel: 'Plus' });
    const started = await context.service.startSignIn(context.owner, { connectionId: account.connectionId });
    await waitFor(() => context.service.signInStatus(context.owner, { signInId: started.signInId }), (view) => view.state === 'awaiting_user');
    context.launcher.children[0]!.finish('fail');
    const done = await waitFor(() => context.service.signInStatus(context.owner, { signInId: started.signInId }), (view) => view.state === 'failed');
    expect(done.failure).toBe('PROVIDER_REFUSED');
    expect(context.service.list(context.owner).accounts[0]).toMatchObject({ status: 'auth_required' });
  });

  it('never relays an address that is not the pinned provider URL', async () => {
    const launcher = new FakeCliLauncher('https://evil.example/codex/device');
    const context = setup({ codexNative: true, launcher });
    const account = context.service.create(context.owner, { authMode: 'native-subscription', runtime: 'codex', displayLabel: 'Plus' });
    const started = await context.service.startSignIn(context.owner, { connectionId: account.connectionId });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(context.service.signInStatus(context.owner, { signInId: started.signInId })).toMatchObject({ state: 'starting', verificationUrl: null, userCode: null });
    launcher.children[0]!.finish('ok');
    const done = await waitFor(() => context.service.signInStatus(context.owner, { signInId: started.signInId }), (view) => view.state === 'failed');
    expect(done.failure).toBe('PROMPT_UNRECOGNIZED');
    expect(context.service.list(context.owner).accounts[0]).toMatchObject({ status: 'auth_required' });
  });

  it('fails a CLI that never shows the expected prompt within the prompt deadline and stops it', async () => {
    const launcher = new FakeCliLauncher('https://evil.example/codex/device');
    const context = setup({ codexNative: true, launcher, promptDeadlineMs: 400 });
    const account = context.service.create(context.owner, { authMode: 'native-subscription', runtime: 'codex', displayLabel: 'Plus' });
    const started = await context.service.startSignIn(context.owner, { connectionId: account.connectionId });
    const done = await waitFor(() => context.service.signInStatus(context.owner, { signInId: started.signInId }), (view) => view.state === 'failed');
    expect(done).toMatchObject({ failure: 'PROMPT_UNRECOGNIZED', verificationUrl: null, userCode: null });
    expect(launcher.children[0]!.stopped).toBe(true);
  });

  it('keeps no login when the account was disabled while the operator signed in', async () => {
    const context = setup({ codexNative: true });
    const account = context.service.create(context.owner, { authMode: 'native-subscription', runtime: 'codex', displayLabel: 'Plus' });
    const started = await context.service.startSignIn(context.owner, { connectionId: account.connectionId });
    await waitFor(() => context.service.signInStatus(context.owner, { signInId: started.signInId }), (view) => view.state === 'awaiting_user');
    // An operator or admission path disabled the account mid-flow; the store has no public disable yet.
    const row = context.store.database.prepare('SELECT record_json FROM runtime_account_connections WHERE connection_id = ?').get(account.connectionId) as { record_json: string };
    context.store.database.prepare('UPDATE runtime_account_connections SET record_json = ? WHERE connection_id = ?')
      .run(JSON.stringify({ ...JSON.parse(row.record_json) as object, status: 'disabled' }), account.connectionId);
    const cleanup = vi.spyOn(context.broker, 'cleanupNativeHome');
    context.launcher.children[0]!.finish('ok');
    const done = await waitFor(() => context.service.signInStatus(context.owner, { signInId: started.signInId }), (view) => view.state === 'failed');
    expect(done).toMatchObject({ failure: 'CONNECTION_ENDED', verificationUrl: null, userCode: null });
    expect(cleanup).toHaveBeenCalledWith(context.owner, account.connectionId);
    expect(context.service.list(context.owner).accounts[0]).toMatchObject({ status: 'disabled' });
  });

  it('ends an open sign-in when its account is revoked, and on cancel', async () => {
    const context = setup({ codexNative: true });
    const account = context.service.create(context.owner, { authMode: 'native-subscription', runtime: 'codex', displayLabel: 'Plus' });
    const started = await context.service.startSignIn(context.owner, { connectionId: account.connectionId });
    await waitFor(() => context.service.signInStatus(context.owner, { signInId: started.signInId }), (view) => view.state === 'awaiting_user');
    context.service.revoke(context.owner, { connectionId: account.connectionId, expectedGrantRevision: 1 });
    expect(context.service.signInStatus(context.owner, { signInId: started.signInId })).toMatchObject({ state: 'failed', failure: 'CONNECTION_ENDED', userCode: null });
    await waitFor(() => context.launcher.children[0]!.stopped, Boolean);
    // A revoked connection cannot sign in again.
    expect((await captureError(() => context.service.startSignIn(context.owner, { connectionId: account.connectionId }))).code).toBe('FORBIDDEN');

    const second = context.service.create(context.owner, { authMode: 'native-subscription', runtime: 'codex', displayLabel: 'Other' });
    const again = await context.service.startSignIn(context.owner, { connectionId: second.connectionId });
    expect(context.service.cancelSignIn(context.owner, { signInId: again.signInId })).toMatchObject({ state: 'cancelled' });
  });

  it('reports a launch that could not attest its egress as a failed sign-in', async () => {
    const launcher = new FakeCliLauncher();
    launcher.failLaunch = new HarnessError('DEPENDENCY_EGRESS_UNAVAILABLE', 'egress not attested', 503, false);
    const context = setup({ codexNative: true, launcher });
    const account = context.service.create(context.owner, { authMode: 'native-subscription', runtime: 'codex', displayLabel: 'Plus' });
    expect(await context.service.startSignIn(context.owner, { connectionId: account.connectionId })).toMatchObject({ state: 'failed', failure: 'EGRESS_UNAVAILABLE' });
  });

  it('refuses to sign in an API-key account', async () => {
    const context = setup({ codexNative: true });
    const credential = context.models.createCredential(context.owner, { label: 'OpenAI', provider: 'openai', apiKey: API_KEY });
    const account = context.service.create(context.owner, { authMode: 'api-key', credentialId: credential.id, runtimeKinds: ['codex'], displayLabel: 'Key' });
    expect((await captureError(() => context.service.startSignIn(context.owner, { connectionId: account.connectionId }))).code).toBe('INVALID_INPUT');
  });
});

describe('native sign-in parsing and container', () => {
  const flow = NATIVE_SIGN_IN_FLOWS.codex!;

  it('accepts only the pinned URL and a strict code after the code prompt', () => {
    expect(parseSignInLine(flow, '   \u001b[94mhttps://auth.openai.com/codex/device\u001b[0m', '')).toEqual({ url: 'https://auth.openai.com/codex/device' });
    expect(parseSignInLine(flow, 'https://auth.openai.com/codex/device?x=1', '')).toEqual({});
    expect(parseSignInLine(flow, 'ABCD-12345', '2. Enter this one-time code (expires in 15 minutes)')).toEqual({ code: 'ABCD-12345' });
    expect(parseSignInLine(flow, 'ABCD-12345', 'something else')).toEqual({});
    expect(parseSignInLine(flow, TOKEN_LINE, '2. Enter this one-time code')).toEqual({});
  });

  it('builds a hardened container bound to one home with provider-only egress', () => {
    const args = signInContainerRunArgs(
      { signInId: 'signin_abcdefghijklmnopqrstuvwx', runtime: 'codex', flow, homePath: '/var/lib/cloud-harness/runtime-homes/abc/acct_x/codex' },
      { container: 'cloud-harness-signin-x', network: 'cloud-harness-signin-x' }, 'agent:latest', 'instance-1'
    );
    expect(args.filter((arg) => arg === '--mount')).toHaveLength(1);
    expect(args).toContain('type=bind,source=/var/lib/cloud-harness/runtime-homes/abc/acct_x/codex,target=/run/cloud-harness/native-home');
    expect(args).toContain('CODEX_HOME=/run/cloud-harness/native-home');
    expect(args).toContain('HTTPS_PROXY=http://provider-egress:3128');
    expect(args).toContain('cloud-harness.agent-container=true');
    expect(args.join(' ')).not.toMatch(/AGENT_MODEL_GATEWAY_URL|docker\.sock|--privileged/u);
    expect(args.slice(args.indexOf('agent:latest') + 1)).toEqual(['login', '--device-auth', '-c', 'cli_auth_credentials_store="file"']);
    expect(() => signInContainerRunArgs(
      { signInId: 'signin_abcdefghijklmnopqrstuvwx', runtime: 'codex', flow, homePath: '/a,b' },
      { container: 'c', network: 'n' }, 'agent:latest', 'instance-1'
    )).toThrow();
  });
});
