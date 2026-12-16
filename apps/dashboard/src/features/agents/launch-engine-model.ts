/**
 * The engine and runtime account rules of the agent launch dialog (ADR 0015, ADR 0016). They only
 * narrow what the operator may pick, from the BFF's redacted `/agent-launch-options` and
 * `/runtime-accounts` reads; `agent_spawn` re-checks every rule (engine switch and CLI version,
 * account owner or grant, status, auth mode, credential and quota) and its refusal is the one that
 * counts. No credential, path or owner id reaches this module.
 */
import type { ModelProfile } from '@/features/models/models-types';
import { CLI_LABELS, type ManagedCli, type RuntimeAccount, STATUS_LABELS } from '@/features/runtime-accounts/runtime-accounts-model';

export type EngineKind = 'pi-coding' | 'pi-durable' | 'codex' | 'claude-code';
export type GatewayApi = 'openai-completions' | 'openai-responses' | 'anthropic-messages';

export type LaunchRuntime = {
  runtime: EngineKind;
  enabled: boolean;
  available: boolean;
  unavailableReason: 'disabled' | 'unsupported-version' | 'unavailable' | null;
  cliVersion: string | null;
  supportedVersions: { min: string; maxExclusive: string } | null;
  adapterRevision: number | null;
  modelApis: GatewayApi[] | null;
};

export type LaunchOptions = {
  runtimes: LaunchRuntime[];
  nativeLogin: Partial<Record<ManagedCli, boolean>>;
  accountAdmission: boolean;
};

export const LAUNCH_OPTIONS_READ = '/agent-launch-options';
/** The engine an omitted `runtime` runs on; the spawn body never names it. */
export const DEFAULT_ENGINE: EngineKind = 'pi-coding';

export const ENGINE_LABELS: Record<EngineKind, string> = {
  'pi-coding': 'Pi',
  'pi-durable': 'Pi Durable',
  codex: CLI_LABELS.codex,
  'claude-code': CLI_LABELS['claude-code']
};

export function isManagedCli(runtime: EngineKind): runtime is ManagedCli {
  return runtime === 'codex' || runtime === 'claude-code';
}

/** The engines this instance has switched on, in contract order. The default engine is always offered. */
export function offeredEngines(options: LaunchOptions | undefined): LaunchRuntime[] {
  const enabled = (options?.runtimes ?? []).filter((view) => view.enabled);
  if (enabled.some((view) => view.runtime === DEFAULT_ENGINE)) return enabled;
  return [{ runtime: DEFAULT_ENGINE, enabled: true, available: true, unavailableReason: null, cliVersion: null, supportedVersions: null, adapterRevision: null, modelApis: null }, ...enabled];
}

function rangeText(range: LaunchRuntime['supportedVersions']): string | undefined {
  return range ? `${range.min} up to, not including, ${range.maxExclusive}` : undefined;
}

/** The installed CLI version against its supported range, for a managed CLI engine; undefined for a Pi engine. */
export function cliVersionText(view: LaunchRuntime): string | undefined {
  if (!isManagedCli(view.runtime)) return undefined;
  const range = rangeText(view.supportedVersions);
  const supported = range ? ` Supported: ${range}.` : '';
  if (view.unavailableReason === 'unsupported-version') {
    return `${ENGINE_LABELS[view.runtime]} ${view.cliVersion ?? '(unknown version)'} is installed, outside the supported range, so it cannot run.${supported}`;
  }
  if (!view.cliVersion) return `${ENGINE_LABELS[view.runtime]} could not be checked in the agent image, so it cannot run now.${supported}`;
  return `${ENGINE_LABELS[view.runtime]} ${view.cliVersion} is installed, within the supported range.${supported}${view.adapterRevision ? ` Adapter revision ${view.adapterRevision}.` : ''}`;
}

/**
 * An engine is selectable when it can start a run now. A refused managed CLI still names the version
 * it found and the supported range, so the operator sees why without opening anything else.
 */
export function engineState(view: LaunchRuntime): { selectable: boolean; label: string } {
  const name = ENGINE_LABELS[view.runtime];
  if (view.available) return { selectable: true, label: isManagedCli(view.runtime) && view.cliVersion ? `${name} ${view.cliVersion}` : name };
  const range = rangeText(view.supportedVersions);
  const supported = range ? `; supported ${range}` : '';
  if (view.unavailableReason === 'unsupported-version') {
    return { selectable: false, label: `${name} ${view.cliVersion ?? ''}`.trimEnd() + ` (unsupported CLI version${supported})` };
  }
  return { selectable: false, label: `${name} (unavailable: the CLI could not be checked${supported})` };
}

const PROFILE_GATEWAY_API: Record<string, GatewayApi> = {
  'chat-completions': 'openai-completions',
  responses: 'openai-responses',
  messages: 'anthropic-messages'
};

/**
 * Whether the profile speaks an API the engine drives through the Model Gateway. A native-login run
 * talks to its provider directly, so the runner skips this check for it, and so does this. A profile
 * that does not report its API mode is not guessed at: the runner decides.
 */
export function profileFitsEngine(view: LaunchRuntime | undefined, profile: ModelProfile | undefined, native: boolean): boolean {
  if (native || !view?.modelApis || !profile) return true;
  const mode = profile.activeRevision?.apiMode;
  if (!mode) return true;
  const api = PROFILE_GATEWAY_API[mode];
  return api === undefined || view.modelApis.includes(api);
}

export type AccountOption = { account: RuntimeAccount; usable: boolean; reason?: string };

/**
 * Whether the dialog offers a runtime account for this engine: only a managed CLI, whose run record
 * names the account on the agent page (a native subscription, or an API-key account under admission).
 */
export function accountsApply(runtime: EngineKind): boolean {
  return isManagedCli(runtime);
}

/**
 * The accounts that can serve this engine, each with whether a spawn may name it and why not.
 * A native subscription needs the owner's native-login switch for the CLI; an API-key or
 * organization account needs runtime account admission and, when the profile reports its
 * credential, that same credential.
 */
export function accountOptions(accounts: readonly RuntimeAccount[], runtime: EngineKind, options: LaunchOptions | undefined, profile: ModelProfile | undefined): AccountOption[] {
  if (!accountsApply(runtime)) return [];
  const profileCredential = profile?.activeRevision?.credentialId ?? profile?.credentialId;
  return accounts.filter((account) => account.runtimeKinds.includes(runtime)).map((account) => {
    if (account.status !== 'active') return { account, usable: false, reason: STATUS_LABELS[account.status].toLowerCase() };
    if (account.authMode === 'native-subscription') {
      return isManagedCli(runtime) && options?.nativeLogin[runtime] === true
        ? { account, usable: true }
        : { account, usable: false, reason: 'subscription runs are off on this instance' };
    }
    if (options?.accountAdmission !== true) return { account, usable: false, reason: 'needs runtime account admission, which is off on this instance' };
    if (account.authMode === 'api-key' && profileCredential && account.credentialId !== profileCredential) {
      return { account, usable: false, reason: 'its credential is not the one this profile uses' };
    }
    return { account, usable: true };
  });
}

/** Whether the chosen account runs on a native subscription, which the Model Gateway does not meter. */
export function isNativeAccount(accounts: readonly RuntimeAccount[], connectionId: string): boolean {
  return accounts.some((account) => account.connectionId === connectionId && account.authMode === 'native-subscription');
}

export type EngineChoiceErrors = { runtime?: string; accountConnectionId?: string };

/** Re-checks the engine and account choice at review, against the reads the form was built from. */
export function engineChoiceErrors(input: {
  runtime: EngineKind;
  accountConnectionId: string;
  options: LaunchOptions | undefined;
  accounts: readonly RuntimeAccount[];
  profile: ModelProfile | undefined;
}): EngineChoiceErrors {
  const errors: EngineChoiceErrors = {};
  if (input.runtime === DEFAULT_ENGINE && input.accountConnectionId === '') return errors;
  const view = offeredEngines(input.options).find((candidate) => candidate.runtime === input.runtime);
  if (!view || !engineState(view).selectable) {
    errors.runtime = 'This engine cannot start a run on this instance now. Choose another engine.';
    return errors;
  }
  if (input.accountConnectionId !== '') {
    const option = accountOptions(input.accounts, input.runtime, input.options, input.profile).find((candidate) => candidate.account.connectionId === input.accountConnectionId);
    if (!option) errors.accountConnectionId = 'This account cannot serve the chosen engine. Choose another account or none.';
    else if (!option.usable) errors.accountConnectionId = `This account cannot be used: ${option.reason ?? 'unavailable'}.`;
  }
  const native = isNativeAccount(input.accounts, input.accountConnectionId);
  if (!profileFitsEngine(view, input.profile, native)) {
    errors.runtime = `${ENGINE_LABELS[input.runtime]} cannot use this profile's API (${input.profile?.activeRevision?.apiMode ?? 'unknown'}). Choose a profile on ${input.runtime === 'codex' ? 'the Responses API' : input.runtime === 'claude-code' ? 'the Anthropic Messages API' : 'Chat Completions or Responses'}.`;
  }
  return errors;
}
