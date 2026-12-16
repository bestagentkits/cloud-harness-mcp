import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, readdirSync, mkdirSync, statSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { RuntimeAccountFlagsSchema } from '@cloud-harness/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { CredentialBroker, type RuntimeCredentialVerifier } from '../src/credential-broker.js';
import { ModelProfileStateRepository } from '../src/model-profile-state-repository.js';
import { RuntimeAccountConnectionStore } from '../src/runtime-account-connection-store.js';
import { SecretKeyring } from '../src/secret-keyring.js';
import { StateStore } from '../src/state-store.js';
import { isWindows, symlinksSupported } from './platform-support.js';

const API_KEY = 'sk-ant-runtime-credential-never-log-me';
const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    try { cleanup(); } catch { /* ignore cleanup error */ }
  }
});

function setup(options: { native?: boolean; verifier?: RuntimeCredentialVerifier } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'runtime-credentials-'));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const store = new StateStore(join(directory, 'state.sqlite'));
  cleanups.push(() => store.close());
  const keyring = new SecretKeyring(1, [{ version: 1, key: randomBytes(32) }]);
  const models = new ModelProfileStateRepository(store.database, keyring);
  const owner = store.resolvePrincipal({ kind: 'owner', ownerId: 'user-1' });
  const other = store.resolvePrincipal({ kind: 'owner', ownerId: 'user-2' });
  const connections = new RuntimeAccountConnectionStore(store.database, models);
  const nativeHomeRoot = join(directory, 'runtime-homes');
  const flags = RuntimeAccountFlagsSchema.parse(options.native ? { nativeSubscriptionAuth: { 'claude-code': true } } : {});
  const broker = new CredentialBroker({ connections, credentials: models, nativeHomeRoot, flags, verifier: options.verifier });
  return { store, models, owner, other, connections, broker, nativeHomeRoot };
}

function connectApiKey(context: ReturnType<typeof setup>) {
  const credential = context.models.createCredential(context.owner, { label: 'Anthropic', provider: 'anthropic', apiKey: API_KEY });
  const connection = context.connections.connect(context.owner, {
    provider: 'anthropic', runtimeKinds: ['claude-code'], authMode: 'api-key', credentialRef: credential.id, displayLabel: 'Work key'
  });
  return { credential, connection };
}

function connectNative(context: ReturnType<typeof setup>) {
  return context.connections.connect(context.owner, {
    provider: 'anthropic', runtimeKinds: ['claude-code'], authMode: 'native-subscription', credentialRef: null, displayLabel: 'Subscription'
  });
}

function captureError(run: () => unknown): Error {
  try {
    run();
  } catch (error) {
    return error as Error;
  }
  throw new Error('expected an error');
}

describe('runtime account connections', () => {
  it('stores metadata only and resolves the key runner-side for the gateway', () => {
    const context = setup();
    const { credential, connection } = connectApiKey(context);
    const row = context.store.database.prepare('SELECT record_json FROM runtime_account_connections WHERE connection_id = ?')
      .get(connection.connectionId) as { record_json: string };
    expect(row.record_json).not.toContain(API_KEY);
    expect(connection).toMatchObject({ status: 'active', grantRevision: 1, credentialRef: credential.id });

    const resolved = context.broker.resolveGatewayCredential(context.owner, connection.connectionId, 'claude-code');
    expect(resolved.secret.reveal()).toBe(API_KEY);
    expect(resolved.credentialId).toBe(credential.id);
  });

  it('never serializes, stringifies or inspects the resolved key', () => {
    const context = setup();
    const { connection } = connectApiKey(context);
    const resolved = context.broker.resolveGatewayCredential(context.owner, connection.connectionId, 'claude-code');
    for (const rendered of [JSON.stringify(resolved), inspect(resolved, { depth: 5 }), String(resolved.secret), `${resolved.secret}`]) {
      expect(rendered).not.toContain(API_KEY);
    }
    expect(JSON.stringify(context.connections.list(context.owner))).not.toContain(API_KEY);
  });

  it('refuses another owner and reads their connection as missing', () => {
    const context = setup();
    const { connection } = connectApiKey(context);
    const error = captureError(() => context.broker.resolveGatewayCredential(context.other, connection.connectionId, 'claude-code'));
    expect(error).toMatchObject({ code: 'NOT_FOUND' });
    expect(context.connections.list(context.other)).toEqual([]);
    expect(captureError(() => context.broker.revoke(context.other, connection.connectionId, 1))).toMatchObject({ code: 'NOT_FOUND' });
    expect(context.connections.get(context.owner, connection.connectionId).status).toBe('active');
  });

  it('refuses to connect another owner\'s model credential or a mismatched provider', () => {
    const context = setup();
    const foreign = context.models.createCredential(context.other, { label: 'Theirs', provider: 'anthropic', apiKey: API_KEY });
    expect(captureError(() => context.connections.connect(context.owner, {
      provider: 'anthropic', runtimeKinds: ['claude-code'], authMode: 'api-key', credentialRef: foreign.id, displayLabel: 'Stolen'
    }))).toMatchObject({ code: 'INVALID_INPUT' });
    const own = context.models.createCredential(context.owner, { label: 'Mine', provider: 'anthropic', apiKey: API_KEY });
    expect(captureError(() => context.connections.connect(context.owner, {
      provider: 'openai', runtimeKinds: ['codex'], authMode: 'api-key', credentialRef: own.id, displayLabel: 'Wrong'
    }))).toMatchObject({ code: 'INVALID_INPUT' });
  });

  it('refuses an organization auth mode without organization ownership, and the reverse', () => {
    const context = setup();
    const credential = context.models.createCredential(context.owner, { label: 'Org', provider: 'anthropic', apiKey: API_KEY });
    expect(captureError(() => context.connections.connect(context.owner, {
      provider: 'anthropic', runtimeKinds: ['claude-code'], authMode: 'organization', credentialRef: credential.id, displayLabel: 'Org'
    }))).toMatchObject({ code: 'INVALID_INPUT' });
    expect(captureError(() => context.connections.connect(context.owner, {
      provider: 'anthropic', runtimeKinds: ['claude-code'], authMode: 'native-subscription', credentialRef: null, displayLabel: 'Org',
      ownership: { kind: 'organization', organizationId: 'org-1' }
    }))).toMatchObject({ code: 'INVALID_INPUT' });
  });

  it('refuses a revoked connection for the next run at once, and the refusal carries no secret', () => {
    const context = setup();
    const { connection } = connectApiKey(context);
    const revoked = context.broker.revoke(context.owner, connection.connectionId, 1);
    expect(revoked).toEqual({ connection: expect.objectContaining({ status: 'revoked', grantRevision: 2 }), cleanupPending: false });
    const error = captureError(() => context.broker.resolveGatewayCredential(context.owner, connection.connectionId, 'claude-code'));
    expect(error).toMatchObject({ code: 'FORBIDDEN' });
    expect(`${error.message} ${inspect(error)}`).not.toContain(API_KEY);
    expect(captureError(() => context.broker.revoke(context.owner, connection.connectionId, 1))).toMatchObject({ code: 'CONFLICT' });
  });

  it('refuses when the underlying model credential is no longer active', () => {
    const context = setup();
    const { credential, connection } = connectApiKey(context);
    context.models.deleteCredential(context.owner, credential.id, credential.generation);
    const error = captureError(() => context.broker.resolveGatewayCredential(context.owner, connection.connectionId, 'claude-code'));
    expect(error).toMatchObject({ code: 'AUTHORIZATION_REQUIRED' });
  });

  it.each(['REVOKED', 'DISABLED'])('refuses when the model credential is %s, with no secret in the error', (status) => {
    const context = setup();
    const { credential, connection } = connectApiKey(context);
    context.store.database.prepare('UPDATE model_provider_credentials SET status = ? WHERE id = ?').run(status, credential.id);
    const error = captureError(() => context.broker.resolveGatewayCredential(context.owner, connection.connectionId, 'claude-code'));
    expect(error).toMatchObject({ code: 'AUTHORIZATION_REQUIRED' });
    expect(`${error.message} ${inspect(error)} ${JSON.stringify(error)}`).not.toContain(API_KEY);
  });

  it('refuses a runtime the connection does not serve', () => {
    const context = setup();
    const { connection } = connectApiKey(context);
    expect(captureError(() => context.broker.resolveGatewayCredential(context.owner, connection.connectionId, 'codex')))
      .toMatchObject({ code: 'INVALID_INPUT' });
  });

  it('ignores records this release cannot read without rewriting or deleting them', () => {
    const context = setup();
    const { connection } = connectApiKey(context);
    const future = JSON.stringify({ ...connection, connectionId: 'acct_future_record_from_newer_release', status: 'suspended', extra: true });
    context.store.database.prepare('INSERT INTO runtime_account_connections (connection_id, principal_id, record_json, updated_at) VALUES (?, ?, ?, ?)')
      .run('acct_future_record_from_newer_release', context.owner, future, 1);
    context.store.database.prepare('INSERT INTO runtime_account_connections (connection_id, principal_id, record_json, updated_at) VALUES (?, ?, ?, ?)')
      .run('acct_corrupt_record_value_00000', context.owner, '{not json', 1);

    expect(context.connections.list(context.owner).map((record) => record.connectionId)).toEqual([connection.connectionId]);
    expect(captureError(() => context.broker.resolveGatewayCredential(context.owner, 'acct_future_record_from_newer_release', 'claude-code')))
      .toMatchObject({ code: 'NOT_FOUND' });
    const kept = context.store.database.prepare('SELECT count(*) AS count FROM runtime_account_connections').get() as { count: number };
    expect(kept.count).toBe(3);
  });

  it('derives status from the provider check and never echoes the check error', async () => {
    const outcomes: Array<'verified' | 'auth_failed'> = ['verified', 'auth_failed'];
    const seen: string[] = [];
    const context = setup({
      verifier: {
        async verifyApiKey({ secret }) {
          seen.push(JSON.stringify(secret));
          const next = outcomes.shift();
          if (!next) throw new Error(`provider rejected ${secret.reveal()}`);
          return next;
        }
      }
    });
    const { connection } = connectApiKey(context);
    const first = await context.broker.preflight(context.owner, connection.connectionId);
    expect(first.outcome).toBe('verified');
    expect(first.connection.lastVerifiedAt).not.toBeNull();
    const second = await context.broker.preflight(context.owner, connection.connectionId);
    expect(second).toMatchObject({ outcome: 'auth_failed', connection: { status: 'auth_required' } });
    const third = await context.broker.preflight(context.owner, connection.connectionId);
    expect(third.outcome).toBe('unavailable');
    expect(JSON.stringify([first, second, third, seen])).not.toContain(API_KEY);
  });
});

describe('native credential homes', () => {
  it('stays off until the owner enables native subscription auth for the runtime', () => {
    const context = setup();
    const connection = connectNative(context);
    expect(connection.status).toBe('auth_required');
    expect(captureError(() => context.broker.materializeNativeHome(context.owner, connection.connectionId, 'claude-code')))
      .toMatchObject({ code: 'FEATURE_DISABLED' });
    expect(existsSync(context.nativeHomeRoot)).toBe(false);
  });

  it('produces one isolated home per connection and refuses another owner', () => {
    const context = setup({ native: true });
    const first = connectNative(context);
    const second = connectNative(context);
    const home = context.broker.materializeNativeHome(context.owner, first.connectionId, 'claude-code');
    const sibling = context.broker.materializeNativeHome(context.owner, second.connectionId, 'claude-code');
    expect(home.homePath).not.toBe(sibling.homePath);
    expect(home.homePath.startsWith(context.nativeHomeRoot)).toBe(true);
    expect(home.homePath).not.toContain(context.owner);
    expect(existsSync(home.homePath)).toBe(true);
    expect(captureError(() => context.broker.materializeNativeHome(context.other, first.connectionId, 'claude-code')))
      .toMatchObject({ code: 'NOT_FOUND' });
  });

  it('reports a home it cannot create as UNAVAILABLE without naming the path', () => {
    const context = setup({ native: true });
    const connection = connectNative(context);
    // The home root's parent is a file, so creating the root fails with a path-bearing ENOTDIR.
    writeFileSync(context.nativeHomeRoot, 'not a directory');
    const broker = new CredentialBroker({
      connections: context.connections, credentials: context.models, nativeHomeRoot: join(context.nativeHomeRoot, 'runtime-homes'),
      flags: RuntimeAccountFlagsSchema.parse({ nativeSubscriptionAuth: { 'claude-code': true } })
    });
    const error = captureError(() => broker.materializeNativeHome(context.owner, connection.connectionId, 'claude-code'));
    expect(error).toMatchObject({ code: 'UNAVAILABLE' });
    expect(error.message).not.toContain('runtime-homes');
    expect(JSON.stringify({ ...error, message: error.message })).not.toContain('runtime-homes');
  });

  it('removes only the connection\'s own home on revoke and delete', () => {
    const context = setup({ native: true });
    const first = connectNative(context);
    const second = connectNative(context);
    const home = context.broker.materializeNativeHome(context.owner, first.connectionId, 'claude-code');
    const sibling = context.broker.materializeNativeHome(context.owner, second.connectionId, 'claude-code');
    writeFileSync(join(home.homePath, 'login.json'), '{}');
    writeFileSync(join(sibling.homePath, 'login.json'), '{}');

    context.broker.revoke(context.owner, first.connectionId, 1);
    expect(existsSync(home.homePath)).toBe(false);
    expect(existsSync(join(sibling.homePath, 'login.json'))).toBe(true);
    expect(existsSync(context.nativeHomeRoot)).toBe(true);
    expect(captureError(() => context.broker.materializeNativeHome(context.owner, first.connectionId, 'claude-code')))
      .toMatchObject({ code: 'FORBIDDEN' });

    context.broker.delete(context.owner, second.connectionId, 1);
    expect(existsSync(sibling.homePath)).toBe(false);
    expect(existsSync(context.nativeHomeRoot)).toBe(true);
    expect(context.connections.list(context.owner).map((record) => record.connectionId)).toEqual([first.connectionId]);
  });

  it.skipIf(!symlinksSupported)('commits a revocation whose home cleanup fails, never follows the symlink, and retries the cleanup', () => {
    const context = setup({ native: true });
    const connection = connectNative(context);
    const home = context.broker.materializeNativeHome(context.owner, connection.connectionId, 'claude-code');
    const outside = mkdtempSync(join(tmpdir(), 'runtime-credentials-outside-'));
    cleanups.push(() => rmSync(outside, { recursive: true, force: true }));
    writeFileSync(join(outside, 'keep.txt'), 'keep');
    const connectionHome = join(home.homePath, '..');
    rmSync(connectionHome, { recursive: true, force: true });
    symlinkSync(outside, connectionHome, 'dir');

    const revoked = context.broker.revoke(context.owner, connection.connectionId, 1);
    expect(revoked).toMatchObject({ cleanupPending: true, connection: { status: 'revoked', grantRevision: 2 } });
    expect(existsSync(join(outside, 'keep.txt'))).toBe(true);
    expect(captureError(() => context.broker.cleanupNativeHome(context.owner, connection.connectionId))).toMatchObject({ code: 'INTERNAL_ERROR' });

    rmSync(connectionHome, { recursive: true, force: true });
    mkdirSync(connectionHome);
    context.broker.cleanupNativeHome(context.owner, connection.connectionId);
    context.broker.cleanupNativeHome(context.owner, connection.connectionId);
    expect(existsSync(connectionHome)).toBe(false);
    expect(existsSync(join(outside, 'keep.txt'))).toBe(true);
  });

  it.skipIf(!symlinksSupported)('refuses to produce a home under a symlinked owner directory', () => {
    const context = setup({ native: true });
    const connection = connectNative(context);
    const home = context.broker.materializeNativeHome(context.owner, connection.connectionId, 'claude-code');
    const ownerHome = join(home.homePath, '..', '..');
    const outside = mkdtempSync(join(tmpdir(), 'runtime-credentials-outside-'));
    cleanups.push(() => rmSync(outside, { recursive: true, force: true }));
    rmSync(ownerHome, { recursive: true, force: true });
    symlinkSync(outside, ownerHome, 'dir');
    expect(captureError(() => context.broker.materializeNativeHome(context.owner, connection.connectionId, 'claude-code')))
      .toMatchObject({ code: 'INTERNAL_ERROR' });
  });

  // POSIX mode bits; Windows has none to check, so the broker skips the uid and mode checks there.
  it.skipIf(isWindows)('tightens a widened home it owns back to 0700 on the next use', () => {
    const context = setup({ native: true });
    const connection = connectNative(context);
    const home = context.broker.materializeNativeHome(context.owner, connection.connectionId, 'claude-code');
    const ownerHome = join(home.homePath, '..', '..');
    chmodSync(ownerHome, 0o755);
    chmodSync(home.homePath, 0o777);
    context.broker.materializeNativeHome(context.owner, connection.connectionId, 'claude-code');
    expect(statSync(ownerHome).mode & 0o777).toBe(0o700);
    expect(statSync(home.homePath).mode & 0o777).toBe(0o700);
    expect(statSync(context.nativeHomeRoot).mode & 0o777).toBe(0o700);
  });

  it('verifies every served runtime home in preflight', async () => {
    const checked: string[] = [];
    const answers: Record<string, 'verified' | 'auth_failed'> = { codex: 'verified', 'claude-code': 'verified' };
    const context = setup({ native: true });
    context.broker = new CredentialBroker({
      connections: context.connections,
      credentials: context.models,
      nativeHomeRoot: context.nativeHomeRoot,
      flags: RuntimeAccountFlagsSchema.parse({ nativeSubscriptionAuth: { 'claude-code': true, codex: true } }),
      verifier: { async verifyNativeLogin({ runtime }) { checked.push(runtime); return answers[runtime]!; } }
    });
    const connection = context.connections.connect(context.owner, {
      provider: 'anthropic', runtimeKinds: ['claude-code', 'codex'], authMode: 'native-subscription', credentialRef: null, displayLabel: 'Both'
    });
    context.broker.materializeNativeHome(context.owner, connection.connectionId, 'claude-code');

    // The codex home was never produced, so the connection is not verified and its status is left alone.
    expect(await context.broker.preflight(context.owner, connection.connectionId))
      .toMatchObject({ outcome: 'unavailable', connection: { status: 'auth_required' } });
    expect(checked).toEqual(['claude-code']);

    context.broker.materializeNativeHome(context.owner, connection.connectionId, 'codex');
    expect(await context.broker.preflight(context.owner, connection.connectionId))
      .toMatchObject({ outcome: 'verified', connection: { status: 'active' } });
    expect(checked).toEqual(['claude-code', 'claude-code', 'codex']);

    answers.codex = 'auth_failed';
    expect(await context.broker.preflight(context.owner, connection.connectionId))
      .toMatchObject({ outcome: 'auth_failed', connection: { status: 'auth_required' } });
  });

  it.skipIf(!symlinksSupported)('keeps the record when its home cannot be removed, so the delete can be retried', () => {
    const context = setup({ native: true });
    const connection = connectNative(context);
    const home = context.broker.materializeNativeHome(context.owner, connection.connectionId, 'claude-code');
    const outside = mkdtempSync(join(tmpdir(), 'runtime-credentials-outside-'));
    cleanups.push(() => rmSync(outside, { recursive: true, force: true }));
    const connectionHome = join(home.homePath, '..');
    rmSync(connectionHome, { recursive: true, force: true });
    symlinkSync(outside, connectionHome, 'dir');

    expect(captureError(() => context.broker.delete(context.owner, connection.connectionId, 1))).toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(context.connections.list(context.owner).map((record) => record.connectionId)).toEqual([connection.connectionId]);

    rmSync(connectionHome, { force: true, recursive: true });
    expect(existsSync(join(outside))).toBe(true);
    context.broker.delete(context.owner, connection.connectionId, 1);
    expect(context.connections.list(context.owner)).toEqual([]);
    expect(existsSync(outside)).toBe(true);
  });

  it('refuses a stale-revision delete in the store and keeps the record', () => {
    const context = setup({ native: true });
    const connection = connectNative(context);
    context.broker.revoke(context.owner, connection.connectionId, 1);
    expect(captureError(() => context.connections.delete(context.owner, connection.connectionId, 1))).toMatchObject({ code: 'CONFLICT' });
    expect(context.connections.get(context.owner, connection.connectionId).grantRevision).toBe(2);
    context.connections.delete(context.owner, connection.connectionId, 2);
    expect(context.connections.list(context.owner)).toEqual([]);
  });

  it('tolerates a home that was never produced', () => {
    const context = setup({ native: true });
    const connection = connectNative(context);
    mkdirSync(context.nativeHomeRoot);
    expect(() => context.broker.delete(context.owner, connection.connectionId, 1)).not.toThrow();
  });

  it('gives a run the home of a signed-in connection only, and never another owner\'s', () => {
    const context = setup({ native: true });
    const connection = connectNative(context);
    // A login still pending can be signed into, but no noninteractive run can use it.
    expect(captureError(() => context.broker.nativeHomeForRun(context.owner, connection.connectionId, 'claude-code')))
      .toMatchObject({ code: 'AUTHORIZATION_REQUIRED' });
    context.connections.recordCheck(context.owner, connection.connectionId, 'active', true);
    const home = context.broker.nativeHomeForRun(context.owner, connection.connectionId, 'claude-code');
    expect(home.homePath.startsWith(context.nativeHomeRoot)).toBe(true);
    expect(home.homePath.endsWith(join(connection.connectionId, 'claude-code'))).toBe(true);
    expect(captureError(() => context.broker.nativeHomeForRun(context.other, connection.connectionId, 'claude-code')))
      .toMatchObject({ code: 'NOT_FOUND' });
    expect(captureError(() => context.broker.nativeHomeForRun(context.owner, connection.connectionId, 'codex')))
      .toMatchObject({ code: 'FEATURE_DISABLED' });
    context.broker.revoke(context.owner, connection.connectionId, 1);
    expect(captureError(() => context.broker.nativeHomeForRun(context.owner, connection.connectionId, 'claude-code')))
      .toMatchObject({ code: 'FORBIDDEN' });
  });

  it.skipIf(isWindows || process.getuid?.() === 0 || process.getuid?.() === 10001)('refuses a non-root runner before creating the agent\'s home', () => {
    const base = setup({ native: true });
    const broker = new CredentialBroker({
      connections: base.connections, credentials: base.models, nativeHomeRoot: base.nativeHomeRoot,
      flags: RuntimeAccountFlagsSchema.parse({ nativeSubscriptionAuth: { 'claude-code': true } }), homeOwner: { uid: 10001, gid: 10001 }
    });
    const connection = connectNative(base);
    base.connections.recordCheck(base.owner, connection.connectionId, 'active', true);
    expect(captureError(() => broker.nativeHomeForRun(base.owner, connection.connectionId, 'claude-code')))
      .toMatchObject({ code: 'UNAVAILABLE' });
    expect(readdirSync(base.nativeHomeRoot, { recursive: true }).some((entry) => String(entry).endsWith('claude-code'))).toBe(false);
  });

  it.skipIf(isWindows || process.getuid?.() !== 0)('hands only the mounted home to the agent uid, keeping every ancestor the runner\'s', () => {
    const base = setup({ native: true });
    const broker = new CredentialBroker({
      connections: base.connections, credentials: base.models, nativeHomeRoot: base.nativeHomeRoot,
      flags: RuntimeAccountFlagsSchema.parse({ nativeSubscriptionAuth: { 'claude-code': true } }), homeOwner: { uid: 10001, gid: 10001 }
    });
    const connection = connectNative(base);
    base.connections.recordCheck(base.owner, connection.connectionId, 'active', true);
    const home = broker.nativeHomeForRun(base.owner, connection.connectionId, 'claude-code');
    expect(statSync(home.homePath)).toMatchObject({ uid: 10001, gid: 10001 });
    expect(statSync(home.homePath).mode & 0o777).toBe(0o700);
    expect(statSync(join(home.homePath, '..')).uid).toBe(0);
    expect(statSync(base.nativeHomeRoot).uid).toBe(0);
    // Resolving again accepts the handed-over home.
    expect(broker.nativeHomeForRun(base.owner, connection.connectionId, 'claude-code').homePath).toBe(home.homePath);
  });
});
