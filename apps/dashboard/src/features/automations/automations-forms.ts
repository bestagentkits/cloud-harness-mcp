import {
  type AutomationAction, type AutomationMatch, type AutomationProvider, type AutomationRule, GITHUB_EVENTS, matchProvider, PROVIDER_EVENT_TYPES, PROVIDERS,
  PROXY_OPERATIONS, RULE_DEFAULTS, SENDER_TYPES, STATE_TRIGGERS
} from './automations-model';

/*
 * Form checks mirror `packages/contracts/src/automations-api.ts`, as the classic Dashboard's
 * `automationRuleInput` and friends do, so an operator sees a field-level message before a
 * round trip. The runner re-validates every field; these are guidance, not the boundary.
 * Each builder returns the exact body the classic page sends, or the field errors that block it.
 */

export type FieldErrors<K extends string = string> = Partial<Record<K, string>>;
type Built<T, K extends string> = { errors: FieldErrors<K>; body?: T };

const REPOSITORY = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\[bot\])?$/;
const PROFILE_ID = /^[A-Za-z0-9._-]{1,80}$/;
const CONNECTION_ID = /^whc_[a-f0-9]{32}$/;
const PROVIDER_ACTOR = /^[^\s\0]{1,254}$/;
const OUTBOUND_CREDENTIAL = /^[\x21-\x7E]{8,1024}$/;
/** Mirrors `suppliedSigningSecret`: the secret Linear issued, 16 to 256 printable characters. */
const SIGNING_SECRET = /^[\x21-\x7E]{16,256}$/;
const PROVIDER_IDS = PROVIDERS.map(([id]) => id);

const repositoryValid = (value: string) => REPOSITORY.test(value) && !value.endsWith('.git') && !(value.split('/')[1] ?? '').startsWith('.');
const labelValid = (value: string) => value.length >= 1 && value.length <= 100 && !/[\0\r\n]/.test(value);
const stateValid = labelValid;
function integer(raw: string, min: number, max: number): number | undefined {
  const text = String(raw ?? '').trim();
  if (!/^\d+$/.test(text)) return undefined;
  const value = Number(text);
  return Number.isSafeInteger(value) && value >= min && value <= max ? value : undefined;
}
const refValid = (value: string) => value.length <= 200 && /^[A-Za-z0-9._/-]+$/.test(value) && !value.startsWith('-') && !value.includes('..');

const MESSAGES = {
  repository: 'Enter the repository as owner/name, without .git.',
  label: 'Enter the label name, up to 100 characters on one line.',
  state: 'Enter a state name, up to 100 characters on one line.',
  credential: 'Enter the credential as 8 to 1024 printable characters without spaces.',
  email: 'Enter the Jira account email.'
} as const;

// --- rules -------------------------------------------------------------------------------

export type RuleFormValues = {
  name: string;
  connectionId: string;
  enabled: boolean;
  repository: string;
  events: string[];
  label: string;
  event: string;
  trigger: string;
  toState: string;
  projectKey: string;
  teamKey: string;
  ignoreBots: boolean;
  actorAllowlist: string;
  checkoutRepository: string;
  ref: string;
  profileId: string;
  instructions: string;
  proxyOperations: string[];
  publishComment: boolean;
  codingProjectId: string;
  codingVerifyCommand: string;
  codingBaseBranch: string;
  ttlSeconds: string;
  maxInputTokens: string;
  maxOutputTokens: string;
  maxCostUsd: string;
  cooldownSeconds: string;
  maxConcurrent: string;
};
export type RuleField = keyof RuleFormValues;
export type RuleBody = { connectionId: string; name: string; enabled: boolean; match: AutomationMatch; action: AutomationAction };

/** The form values for a new rule on `connectionId`, or an edit of `rule`. New rules start disabled. */
export function ruleFormValues(rule: AutomationRule | undefined, connectionId = ''): RuleFormValues {
  const match = rule?.match ?? {};
  const action = rule?.action;
  const budget = { ...RULE_DEFAULTS, ...(action?.budget ?? {}) };
  const provider = rule ? matchProvider(match) : undefined;
  const stateTrigger = provider ? STATE_TRIGGERS[provider]?.[0] : undefined;
  return {
    name: rule?.name ?? '',
    connectionId: rule?.connectionId ?? connectionId,
    enabled: rule?.enabled === true,
    repository: match.repository ?? '',
    events: match.events?.length ? [...match.events] : ['issues'],
    label: match.label ?? '',
    event: match.event ?? '',
    trigger: stateTrigger && match.trigger === stateTrigger ? stateTrigger : 'label_added',
    toState: (provider === 'jira' ? match.toStatus : match.toState) ?? '',
    projectKey: match.projectKey ?? '',
    teamKey: match.teamKey ?? '',
    ignoreBots: match.ignoreBots !== false,
    actorAllowlist: (match.actorAllowlist ?? []).join(', '),
    checkoutRepository: action?.repository ?? '',
    ref: action?.ref ?? '',
    profileId: action?.profileId ?? '',
    instructions: action?.instructions ?? '',
    proxyOperations: action?.proxyOperations?.length ? [...action.proxyOperations] : [...PROXY_OPERATIONS],
    publishComment: action?.publishComment === true,
    codingProjectId: action?.coding?.projectId ?? '',
    codingVerifyCommand: action?.coding?.verifyCommand ?? '',
    codingBaseBranch: action?.coding?.baseBranch ?? '',
    ttlSeconds: String(budget.ttlSeconds),
    maxInputTokens: String(budget.maxInputTokens),
    maxOutputTokens: String(budget.maxOutputTokens),
    maxCostUsd: Number.isFinite(budget.maxCostMicros) ? String(budget.maxCostMicros / 1_000_000) : '2',
    cooldownSeconds: String(action?.cooldownSeconds ?? RULE_DEFAULTS.cooldownSeconds),
    maxConcurrent: String(action?.maxConcurrent ?? RULE_DEFAULTS.maxConcurrent)
  };
}

/** The rule's match for one provider's form fields, mirroring that provider's match schema. */
function ruleMatch(values: RuleFormValues, provider: AutomationProvider, errors: FieldErrors<RuleField>): AutomationMatch {
  const label = values.label.trim();
  const actors = values.actorAllowlist.split(/[\s,]+/).filter(Boolean);
  const actorFilters = () => ({ ignoreBots: values.ignoreBots, ...(actors.length ? { actorAllowlist: actors } : {}) });
  if (provider === 'github') {
    const repository = values.repository.trim();
    if (!repositoryValid(repository)) errors.repository = MESSAGES.repository;
    const known = GITHUB_EVENTS.map(([id]) => id);
    const events = [...new Set(values.events)].filter((event) => known.includes(event));
    if (!events.length) errors.events = 'Choose at least one event.';
    if (!labelValid(label)) errors.label = MESSAGES.label;
    if (actors.length > 50 || actors.some((login) => !LOGIN.test(login))) errors.actorAllowlist = 'List up to 50 GitHub logins separated by commas.';
    return { repository, events, label, ...actorFilters() };
  }
  if (provider === 'custom') {
    const event = values.event.trim();
    if (!/^[A-Za-z0-9._:-]{1,64}$/.test(event)) errors.event = 'Enter an event name of letters, digits and . _ : - (up to 64).';
    if (label && !labelValid(label)) errors.label = MESSAGES.label;
    return { provider, event, ...(label ? { label } : {}) };
  }
  const jira = provider === 'jira';
  const stateTrigger = STATE_TRIGGERS[provider]?.[0] ?? 'state_changed';
  const trigger = values.trigger === stateTrigger ? stateTrigger : 'label_added';
  const target = values.toState.trim();
  if (trigger === 'label_added' && !labelValid(label)) errors.label = MESSAGES.label;
  if (trigger !== 'label_added' && target && !stateValid(target)) errors.toState = MESSAGES.state;
  if (actors.length > 50 || actors.some((actor) => !PROVIDER_ACTOR.test(actor))) errors.actorAllowlist = 'List up to 50 actors separated by commas.';
  const condition = trigger === 'label_added' ? { label } : (target ? { [jira ? 'toStatus' : 'toState']: target } : {});
  if (jira) {
    const projectKey = values.projectKey.trim();
    if (!/^[A-Za-z][A-Za-z0-9_]{0,19}$/.test(projectKey)) errors.projectKey = 'Enter the Jira project key, such as ENG.';
    return { provider, projectKey, trigger, ...condition, ...actorFilters() };
  }
  const teamKey = values.teamKey.trim();
  if (teamKey && !/^[A-Za-z0-9_]{1,16}$/.test(teamKey)) errors.teamKey = 'Enter the Linear team key, such as ENG, or leave it empty.';
  return { provider, ...(teamKey ? { teamKey } : {}), trigger, ...condition, ...actorFilters() };
}

/**
 * The optional coding block: all three fields or none. An edit that leaves the fields filled
 * keeps coding on. Coding runs answer a GitHub issue or pull request only.
 */
function codingInput(values: RuleFormValues, provider: AutomationProvider, errors: FieldErrors<RuleField>) {
  const projectId = values.codingProjectId.trim();
  const verifyCommand = values.codingVerifyCommand.trim();
  const baseBranch = values.codingBaseBranch.trim();
  if (!projectId && !verifyCommand && !baseBranch) return undefined;
  if (provider !== 'github') errors.codingProjectId = 'Coding runs are available only for GitHub rules. Leave the coding fields empty.';
  else if (!/^prj_[A-Za-z0-9_-]{20,80}$/.test(projectId)) errors.codingProjectId = 'Enter the policy project id (prj_…).';
  if (verifyCommand.length > 512 || !/^[A-Za-z0-9._:@/=+-]+(?: [A-Za-z0-9._:@/=+-]+)*$/.test(verifyCommand)) {
    errors.codingVerifyCommand = 'Enter the verify command as plain words separated by single spaces, without shell syntax.';
  }
  if (!refValid(baseBranch) || baseBranch.startsWith('agent/')) {
    errors.codingBaseBranch = 'Enter the base branch name, for example main. It cannot be an agent/ branch.';
  }
  return { projectId, verifyCommand, baseBranch };
}

/** The rule create body for the form's values and the connection's provider. */
export function ruleInput(values: RuleFormValues, provider: AutomationProvider): Built<RuleBody, RuleField> {
  const errors: FieldErrors<RuleField> = {};
  const name = values.name.trim();
  if (!name || name.length > 100) errors.name = 'Enter a rule name of 1 to 100 characters.';
  const connectionId = values.connectionId;
  if (!CONNECTION_ID.test(connectionId) || !PROVIDER_IDS.includes(provider)) errors.connectionId = 'Choose a connection.';
  const match = ruleMatch(values, provider, errors);
  const checkoutRepository = provider === 'github' ? '' : values.checkoutRepository.trim();
  if (provider !== 'github' && !repositoryValid(checkoutRepository)) errors.checkoutRepository = 'Enter the GitHub repository to check out as owner/name, without .git.';
  const ref = values.ref.trim();
  if (ref && !refValid(ref)) errors.ref = 'Enter a branch or tag name, or leave it empty for the default branch.';
  const profileId = values.profileId;
  if (!PROFILE_ID.test(profileId)) errors.profileId = 'Choose a model profile.';
  const instructions = values.instructions;
  if (!instructions.trim() || instructions.length > 16_000 || instructions.includes('\0')) errors.instructions = 'Enter instructions of up to 16,000 characters.';
  const proxyOperations = [...new Set(values.proxyOperations)].filter((operation) => (PROXY_OPERATIONS as readonly string[]).includes(operation));
  if (!proxyOperations.length) errors.proxyOperations = 'Allow at least one operation.';
  const ttlSeconds = integer(values.ttlSeconds, 60, 7_200);
  if (ttlSeconds === undefined) errors.ttlSeconds = 'Enter a time limit from 60 to 7200 seconds.';
  const maxInputTokens = integer(values.maxInputTokens, 1, 2_000_000);
  if (maxInputTokens === undefined) errors.maxInputTokens = 'Enter an input token limit from 1 to 2,000,000.';
  const maxOutputTokens = integer(values.maxOutputTokens, 1, 2_000_000);
  if (maxOutputTokens === undefined) errors.maxOutputTokens = 'Enter an output token limit from 1 to 2,000,000.';
  const costRaw = values.maxCostUsd.trim();
  const costUsd = Number(costRaw);
  const maxCostMicros = costRaw !== '' && Number.isFinite(costUsd) ? Math.round(costUsd * 1_000_000) : Number.NaN;
  if (!(maxCostMicros >= 0 && maxCostMicros <= 100_000_000)) errors.maxCostUsd = 'Enter a cost limit from 0 to 100 USD.';
  const cooldownSeconds = integer(values.cooldownSeconds, 0, 86_400);
  if (cooldownSeconds === undefined) errors.cooldownSeconds = 'Enter a cooldown from 0 to 86400 seconds.';
  const maxConcurrent = integer(values.maxConcurrent, 1, 5);
  if (maxConcurrent === undefined) errors.maxConcurrent = 'Enter from 1 to 5 concurrent runs.';
  const coding = codingInput(values, provider, errors);
  if (Object.keys(errors).length) return { errors };
  return {
    errors: {},
    body: {
      connectionId,
      name,
      enabled: values.enabled,
      match,
      action: {
        ...(checkoutRepository ? { repository: checkoutRepository } : {}),
        ...(ref ? { ref } : {}),
        profileId,
        instructions,
        proxyOperations,
        budget: { ttlSeconds: ttlSeconds as number, maxInputTokens: maxInputTokens as number, maxOutputTokens: maxOutputTokens as number, maxCostMicros },
        publishComment: values.publishComment,
        cooldownSeconds: cooldownSeconds as number,
        maxConcurrent: maxConcurrent as number,
        ...(coding ? { coding } : {})
      }
    }
  };
}

/** The rule update body: the full replacement match and action plus the generation the form was fenced on. */
export function ruleUpdateInput(rule: Pick<AutomationRule, 'generation'>, body: RuleBody) {
  return { expectedGeneration: Number(rule.generation), name: body.name, enabled: body.enabled, match: body.match, action: body.action };
}

// --- rule preview ------------------------------------------------------------------------

export type PreviewFormValues = {
  event: string;
  repository: string;
  label: string;
  senderLogin: string;
  senderType: string;
  eventType: string;
  scope: string;
  fromState: string;
  toState: string;
  actorLogin: string;
  actorIsBot: boolean;
};

/** The sample form prefilled from the rule: GitHub keeps its original sample, the others the normalized one. */
export function previewFormValues(rule: AutomationRule): PreviewFormValues {
  const match = rule.match ?? {};
  const provider = matchProvider(match);
  const stateTrigger = STATE_TRIGGERS[provider]?.[0];
  const eventTypes = PROVIDER_EVENT_TYPES[provider] ?? [];
  const eventType = (stateTrigger && match.trigger === stateTrigger ? eventTypes.find((type) => type.endsWith(stateTrigger)) : eventTypes[0]) ?? '';
  const scope = (provider === 'jira' ? match.projectKey : provider === 'custom' ? match.event : match.teamKey) ?? '';
  return {
    event: match.events?.[0] ?? 'issues',
    repository: match.repository ?? '',
    label: match.label ?? '',
    senderLogin: '',
    senderType: 'User',
    eventType,
    scope: scope || (provider === 'linear' ? 'ENG' : ''),
    fromState: '',
    toState: (provider === 'jira' ? match.toStatus : match.toState) ?? '',
    actorLogin: '',
    actorIsBot: false
  };
}

export function previewSample(values: PreviewFormValues, provider: AutomationProvider): Built<Record<string, unknown>, keyof PreviewFormValues> {
  const errors: FieldErrors<keyof PreviewFormValues> = {};
  const label = values.label.trim();
  if (provider === 'github') {
    const event = values.event;
    if (!GITHUB_EVENTS.some(([id]) => id === event)) errors.event = 'Choose an event.';
    const repository = values.repository.trim();
    if (!repositoryValid(repository)) errors.repository = MESSAGES.repository;
    if (!labelValid(label)) errors.label = MESSAGES.label;
    const senderLogin = values.senderLogin.trim();
    if (!LOGIN.test(senderLogin)) errors.senderLogin = 'Enter a GitHub login.';
    const senderType = values.senderType || 'User';
    if (!(SENDER_TYPES as readonly string[]).includes(senderType)) errors.senderType = 'Choose a sender type.';
    if (Object.keys(errors).length) return { errors };
    return { errors: {}, body: { event, repository, label, senderLogin, senderType } };
  }
  const eventType = values.eventType;
  if (!(PROVIDER_EVENT_TYPES[provider] ?? []).includes(eventType)) errors.eventType = 'Choose an event type.';
  const scope = values.scope.trim();
  if (!scope || scope.length > 200) errors.scope = 'Enter the team key, project key or event name, up to 200 characters.';
  if (label && !labelValid(label)) errors.label = MESSAGES.label;
  const fromState = values.fromState.trim();
  if (fromState && !stateValid(fromState)) errors.fromState = MESSAGES.state;
  const toState = values.toState.trim();
  if (toState && !stateValid(toState)) errors.toState = MESSAGES.state;
  const login = values.actorLogin.trim();
  if (!PROVIDER_ACTOR.test(login)) errors.actorLogin = 'Enter the actor id, email or login, without spaces.';
  if (Object.keys(errors).length) return { errors };
  return {
    errors: {},
    body: {
      provider, eventType, scope,
      ...(label ? { label } : {}), ...(fromState ? { fromState } : {}), ...(toState ? { toState } : {}),
      actor: { login, isBot: values.actorIsBot }
    }
  };
}

// --- connections -------------------------------------------------------------------------

export type ConnectionFormValues = { name: string; provider: AutomationProvider; apiKey: string; signingSecret: string; baseUrl: string; email: string; apiToken: string };
export type ConnectionField = keyof ConnectionFormValues;
export const CONNECTION_DEFAULTS: ConnectionFormValues = { name: '', provider: 'github', apiKey: '', signingSecret: '', baseUrl: '', email: '', apiToken: '' };

/**
 * The connection create body, mirroring `AutomationConnectionCreateInputSchema`. Only the chosen
 * provider's fields are read, so a value typed for another provider never leaves the form.
 * Credentials and a supplied Linear signing secret are sent once and never read back.
 */
export function connectionInput(values: ConnectionFormValues): Built<Record<string, unknown>, ConnectionField> {
  const errors: FieldErrors<ConnectionField> = {};
  const name = values.name.trim();
  if (!name || name.length > 100) errors.name = 'Enter a connection name of 1 to 100 characters.';
  const provider = values.provider;
  if (!PROVIDER_IDS.includes(provider)) errors.provider = 'Choose a provider.';
  const credential = (field: 'apiKey' | 'apiToken') => {
    const value = values[field].trim();
    if (value && !OUTBOUND_CREDENTIAL.test(value)) errors[field] = MESSAGES.credential;
    return value;
  };
  let extra: Record<string, string> = {};
  if (provider === 'linear') {
    const apiKey = credential('apiKey');
    const signingSecret = values.signingSecret.trim();
    if (signingSecret && !SIGNING_SECRET.test(signingSecret)) errors.signingSecret = signingSecretMessage;
    extra = { ...(apiKey ? { apiKey } : {}), ...(signingSecret ? { signingSecret } : {}) };
  } else if (provider === 'jira') {
    const baseUrl = values.baseUrl.trim();
    let origin = '';
    try {
      const url = new URL(baseUrl);
      if (url.protocol === 'https:' && !url.username && !url.password && !url.port && url.pathname === '/' && !url.search && !url.hash) origin = url.origin;
    } catch { /* reported below */ }
    if (!origin) errors.baseUrl = 'Enter the Jira site as an https origin, such as https://example.atlassian.net.';
    const email = values.email.trim();
    if (email && (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) errors.email = MESSAGES.email;
    const apiToken = credential('apiToken');
    if (Boolean(email) !== Boolean(apiToken)) errors.apiToken = 'Set the account email and API token together, or leave both empty.';
    extra = { baseUrl: origin, ...(email ? { email } : {}), ...(apiToken ? { apiToken } : {}) };
  }
  if (Object.keys(errors).length) return { errors };
  return { errors: {}, body: { provider, name, ...extra } };
}

export const signingSecretMessage = 'Enter the signing secret Linear shows, 16 to 256 printable characters without spaces.';

/** A supplied Linear signing secret for a rotation, or the error; empty means "generate a new one". */
export function rotateSigningSecret(raw: string): { error?: string; signingSecret?: string } {
  const value = raw.trim();
  if (!value) return {};
  return SIGNING_SECRET.test(value) ? { signingSecret: value } : { error: signingSecretMessage };
}

export type CredentialsFormValues = { apiKey: string; email: string; apiToken: string };

/** The `connection_update` credential fields: a Linear key, or a Jira email and token together. */
export function credentialsInput(values: CredentialsFormValues, provider: AutomationProvider): Built<Record<string, string>, keyof CredentialsFormValues | 'provider'> {
  const errors: FieldErrors<keyof CredentialsFormValues | 'provider'> = {};
  const credential = (field: 'apiKey' | 'apiToken') => {
    const value = values[field].trim();
    if (!OUTBOUND_CREDENTIAL.test(value)) errors[field] = MESSAGES.credential;
    return value;
  };
  if (provider === 'linear') {
    const apiKey = credential('apiKey');
    return Object.keys(errors).length ? { errors } : { errors: {}, body: { apiKey } };
  }
  if (provider !== 'jira') return { errors: { provider: 'Only Linear and Jira connections have an outbound credential.' } };
  const email = values.email.trim();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) errors.email = MESSAGES.email;
  const apiToken = credential('apiToken');
  return Object.keys(errors).length ? { errors } : { errors: {}, body: { email, apiToken } };
}
