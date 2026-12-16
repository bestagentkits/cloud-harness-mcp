import { describe, expect, it } from 'vitest';
import type { ModelProfile } from '@/features/models/models-types';
import type { RuntimeAccount } from '@/features/runtime-accounts/runtime-accounts-model';
import {
  accountOptions, cliVersionText, engineChoiceErrors, engineState, type LaunchOptions, type LaunchRuntime, offeredEngines, profileFitsEngine
} from './launch-engine-model';

const pi = (overrides: Partial<LaunchRuntime> = {}): LaunchRuntime => ({
  runtime: 'pi-coding', enabled: true, available: true, unavailableReason: null, cliVersion: null, supportedVersions: null, adapterRevision: null,
  modelApis: ['openai-completions', 'openai-responses'], ...overrides
});
const codex = (overrides: Partial<LaunchRuntime> = {}): LaunchRuntime => ({
  runtime: 'codex', enabled: true, available: true, unavailableReason: null, cliVersion: '0.178.0',
  supportedVersions: { min: '0.170.0', maxExclusive: '0.180.0' }, adapterRevision: 3, modelApis: ['openai-responses'], ...overrides
});
const options = (overrides: Partial<LaunchOptions> = {}): LaunchOptions => ({
  runtimes: [pi(), pi({ runtime: 'pi-durable', enabled: false, available: false, unavailableReason: 'disabled' }), codex()],
  nativeLogin: { codex: true, 'claude-code': false },
  accountAdmission: false,
  ...overrides
});
const account = (overrides: Partial<RuntimeAccount> = {}): RuntimeAccount => ({
  connectionId: `acct_${'n'.repeat(24)}`, provider: 'openai', runtimeKinds: ['codex'], authMode: 'native-subscription', credentialId: null,
  status: 'active', grantRevision: 1, lastVerifiedAt: null, displayLabel: 'My ChatGPT', createdAt: 1, updatedAt: 1, ...overrides
});
const profile = (apiMode: 'chat-completions' | 'responses' | 'messages', credentialId = 'cred_a'): ModelProfile => ({
  id: 'p', displayName: 'P', status: 'ACTIVE', generation: 1, activeRevisionId: 'rev', activeRevision: {
    credentialId, model: 'm', apiMode, pricing: { inputMicrosPerMillionTokens: 1, outputMicrosPerMillionTokens: 1 },
    limits: { maxInputTokens: 1, maxOutputTokens: 1, maxCostMicros: 1 }, maxProxyOperations: []
  }
} as ModelProfile);

describe('launch engine rules', () => {
  it('offers only the engines the instance switched on, and always the default engine', () => {
    expect(offeredEngines(options()).map((view) => view.runtime)).toEqual(['pi-coding', 'codex']);
    expect(offeredEngines(undefined).map((view) => view.runtime)).toEqual(['pi-coding']);
  });

  it('shows the installed CLI version against its supported range, and refuses one outside it', () => {
    expect(engineState(codex())).toEqual({ selectable: true, label: 'Codex CLI 0.178.0' });
    expect(cliVersionText(codex())).toMatch(/Codex CLI 0\.178\.0 is installed, within the supported range\. Supported: 0\.170\.0 up to, not including, 0\.180\.0\. Adapter revision 3\./);
    const outdated = codex({ available: false, unavailableReason: 'unsupported-version', cliVersion: '0.160.0' });
    expect(engineState(outdated)).toEqual({ selectable: false, label: 'Codex CLI 0.160.0 (unsupported CLI version; supported 0.170.0 up to, not including, 0.180.0)' });
    expect(engineState(codex({ available: false, unavailableReason: 'unavailable', cliVersion: null }))).toEqual({ selectable: false, label: 'Codex CLI (unavailable: the CLI could not be checked; supported 0.170.0 up to, not including, 0.180.0)' });
    expect(cliVersionText(outdated)).toMatch(/0\.160\.0 is installed, outside the supported range/);
    expect(cliVersionText(pi())).toBeUndefined();
  });

  it('matches the profile API to the engine, except for a native subscription run', () => {
    expect(profileFitsEngine(codex(), profile('responses'), false)).toBe(true);
    expect(profileFitsEngine(codex(), profile('chat-completions'), false)).toBe(false);
    expect(profileFitsEngine(codex(), profile('chat-completions'), true)).toBe(true);
    expect(profileFitsEngine(pi(), profile('messages'), false)).toBe(false);
  });

  it('lists accounts for the engine with the reason each unusable one is refused', () => {
    const native = account();
    const signedOut = account({ connectionId: `acct_${'o'.repeat(24)}`, status: 'auth_required' });
    const apiKey = account({ connectionId: `acct_${'k'.repeat(24)}`, authMode: 'api-key', credentialId: 'cred_a' });
    const otherCli = account({ connectionId: `acct_${'x'.repeat(24)}`, runtimeKinds: ['claude-code'] });
    const listed = accountOptions([native, signedOut, apiKey, otherCli], 'codex', options(), profile('responses'));
    expect(listed.map((option) => [option.account.connectionId, option.usable, option.reason])).toEqual([
      [native.connectionId, true, undefined],
      [signedOut.connectionId, false, 'sign-in required'],
      [apiKey.connectionId, false, 'needs runtime account admission, which is off on this instance']
    ]);
    const admitted = accountOptions([apiKey], 'codex', options({ accountAdmission: true }), profile('responses', 'cred_b'));
    expect(admitted[0]).toMatchObject({ usable: false, reason: 'its credential is not the one this profile uses' });
    expect(accountOptions([apiKey], 'codex', options({ accountAdmission: true }), profile('responses'))[0]).toMatchObject({ usable: true });
    expect(accountOptions([native], 'codex', options({ nativeLogin: { codex: false } }), undefined)[0]).toMatchObject({ usable: false, reason: 'subscription runs are off on this instance' });
    expect(accountOptions([native], 'pi-coding', options(), undefined)).toEqual([]);
    // The dialog offers accounts only for a managed CLI, even under account admission.
    const piKey = account({ connectionId: `acct_${'p'.repeat(24)}`, authMode: 'api-key', credentialId: 'cred_a', runtimeKinds: ['pi-coding'] });
    expect(accountOptions([piKey], 'pi-coding', options({ accountAdmission: true }), profile('chat-completions'))).toEqual([]);
  });

  it('re-checks the choice at review', () => {
    const base = { options: options(), accounts: [account()], profile: profile('responses') };
    expect(engineChoiceErrors({ ...base, runtime: 'pi-coding', accountConnectionId: '' })).toEqual({});
    expect(engineChoiceErrors({ ...base, runtime: 'codex', accountConnectionId: '' })).toEqual({});
    expect(engineChoiceErrors({ ...base, runtime: 'claude-code', accountConnectionId: '' }).runtime).toMatch(/cannot start a run/);
    expect(engineChoiceErrors({ ...base, runtime: 'codex', accountConnectionId: '', profile: profile('chat-completions') }).runtime).toMatch(/Responses API/);
    // A native subscription run is not bound to the profile's Gateway API.
    expect(engineChoiceErrors({ ...base, runtime: 'codex', accountConnectionId: account().connectionId, profile: profile('chat-completions') })).toEqual({});
    expect(engineChoiceErrors({ ...base, runtime: 'codex', accountConnectionId: `acct_${'z'.repeat(24)}` }).accountConnectionId).toMatch(/cannot serve/);
  });
});
