import { describe, expect, it } from 'vitest';
import { ApiError, ForbiddenError, ServerError } from '@/lib/api-client';
import {
  CONNECTION_DEFAULTS, connectionInput, credentialsInput, previewFormValues, previewSample, rotateSigningSecret, ruleFormValues, ruleInput, ruleUpdateInput,
  signingSecretMessage
} from './automations-forms';
import {
  type AutomationRule, blockedState, costText, countText, deliveryCountsText, latencyText, links, matchSummary, rateText, receiptOutcomeText, resourceText,
  usageText, webhookUrl, workflowIsTerminal, workflowStateLabel
} from './automations-model';
import { deliveriesSearch, metricsSearch, runsSearch } from './automations-search';
import { replayAnnouncement } from './deliveries-page';

const CONNECTION = `whc_${'a'.repeat(32)}`;
const RULE = `arl_${'b'.repeat(32)}`;
const WORKFLOW = `wfl_${'c'.repeat(32)}`;
const PROJECT = `prj_${'p'.repeat(24)}`;
const LINEAR_SECRET = 'lin_wh_0123456789abcdef';

function githubValues(overrides: Partial<ReturnType<typeof ruleFormValues>> = {}) {
  return { ...ruleFormValues(undefined, CONNECTION), name: 'Triage', repository: 'acme/app', label: 'agent', profileId: 'default', instructions: 'Fix it.', ...overrides };
}

describe('automations search params', () => {
  it('keeps only known runs filters and well-formed ids', () => {
    expect(runsSearch({ state: 'FAILED', ruleId: RULE, publishState: 'FAILED', extra: 'x' })).toEqual({ state: 'FAILED', ruleId: RULE, publishState: 'FAILED' });
    expect(runsSearch({ state: 'NOPE', ruleId: 'arl_short', publishState: 'x' })).toEqual({ state: undefined, ruleId: undefined, publishState: undefined });
  });

  it('keeps a delivery connection filter only when it is a connection id', () => {
    expect(deliveriesSearch({ connectionId: CONNECTION, state: 'QUARANTINED' })).toEqual({ connectionId: CONNECTION, state: 'QUARANTINED' });
    expect(deliveriesSearch({ connectionId: '../x', state: 'DONE' })).toEqual({ connectionId: undefined, state: undefined });
  });

  it('accepts the three metrics windows only', () => {
    expect(metricsSearch({ windowDays: 30 })).toEqual({ windowDays: 30 });
    expect(metricsSearch({ windowDays: '1' })).toEqual({ windowDays: 1 });
    expect(metricsSearch({ windowDays: 14 })).toEqual({ windowDays: undefined });
  });
});

describe('automations model', () => {
  it('tells disabled, denied and unreachable apart, and leaves other failures in place', () => {
    expect(blockedState(new ServerError(503, 'Automations are disabled on this instance.'))).toBe('disabled');
    expect(blockedState(new ServerError(503, 'Automations are not available.'))).toBe('disabled');
    expect(blockedState(new ServerError(503, 'Automations are temporarily unavailable.'))).toBe('unavailable');
    expect(blockedState(new ForbiddenError(403, 'Forbidden'))).toBe('denied');
    expect(blockedState(new ApiError(400, 'Bad input'))).toBeUndefined();
    expect(blockedState(new ServerError(500, 'Boom'))).toBeUndefined();
  });

  it('labels states and reports missing numbers as not reported', () => {
    expect(workflowStateLabel('WAITING_FOR_HUMAN')[0]).toMatch(/waiting/i);
    expect(workflowIsTerminal('COMPLETED')).toBe(true);
    expect(workflowIsTerminal('RUNNING')).toBe(false);
    expect(countText(undefined)).toBe('Not reported');
    expect(costText(1_234_500)).toBe('$1.2345');
    expect(costText(null)).toBe('Not reported');
    expect(usageText({ inputTokens: 10, outputTokens: 5, costMicros: 0 } as never)).toBe('10 in · 5 out · $0.0000');
    expect(rateText(0.5)).toBe('50.0%');
    expect(rateText(null)).toBe('No finished runs');
    expect(latencyText(900)).toBe('900 ms');
    expect(latencyText(90_000)).toBe('90.0 s');
    expect(latencyText(600_000)).toBe('10.0 min');
    expect(latencyText(null)).toBe('—');
    expect(deliveryCountsText({ RECEIVED: 1, PROCESSED: 2, IGNORED: 0, QUARANTINED: 3 })).toMatch(/^1 .* · 2 .* · 0 .* · 3 /);
  });

  it('describes resources and receipts', () => {
    expect(resourceText({ repository: 'acme/app', resourceNumber: 7 })).toBe('acme/app#7');
    expect(resourceText({ repository: 'linear', resourceRef: 'ENG-1' })).toBe('ENG-1 · linear');
    expect(resourceText(undefined)).toBe('Unknown resource');
    expect(receiptOutcomeText({ exitCode: 0, commitSha: 'a'.repeat(40) } as never)).toContain('exit 0');
    expect(receiptOutcomeText(undefined)).toBe('');
  });

  it('builds links only from ids that match their own pattern', () => {
    expect(links.run(WORKFLOW)).toBe(WORKFLOW);
    expect(links.run('wfl_../../x')).toBeUndefined();
    expect(links.project(PROJECT)).toBe(PROJECT);
    expect(links.traceHref(`trc_${'a'.repeat(26)}`)).toBe(`/dashboard/traces/trc_${'a'.repeat(26)}`);
    expect(links.traceHref('javascript:alert(1)')).toBeUndefined();
    expect(links.traceHref(`trc_${'a'.repeat(26)}/../x`)).toBeUndefined();
    expect(links.agentTracesHref(`agent_${'a'.repeat(24)}`)).toBe(`/dashboard/traces?agentId=agent_${'a'.repeat(24)}`);
    expect(links.agentTracesHref('agent_x&workspaceId=1')).toBeUndefined();
    expect(links.agentTracesHref(null)).toBeUndefined();
    expect(links.connection(`whc_${'a'.repeat(32)}`)).toBe(`whc_${'a'.repeat(32)}`);
    expect(links.connection('whc_../x')).toBeUndefined();
    expect(webhookUrl('https://harness.example', '/webhooks/automations/x')).toBe('https://harness.example/webhooks/automations/x');
  });

  it('summarises a rule match per provider', () => {
    const rule = { match: { repository: 'acme/app', events: ['issues'], label: 'agent', actorAllowlist: ['alice', 'bob'] }, action: {} } as unknown as AutomationRule;
    expect(matchSummary(rule)).toEqual({ primary: 'acme/app', secondary: 'Issues · label agent · 2 allowed actors' });
    const linear = { match: { provider: 'linear', teamKey: 'ENG', trigger: 'state_changed', toState: 'Todo' }, action: { repository: 'acme/app' } } as unknown as AutomationRule;
    expect(matchSummary(linear)).toEqual({ primary: 'Linear ENG', secondary: 'moved to Todo · checks out acme/app' });
  });

  it('announces how many runs a replay started', () => {
    expect(replayAnnouncement({ workflowIds: [WORKFLOW] })).toBe('Delivery replayed. 1 run started.');
    expect(replayAnnouncement({ workflowIds: [WORKFLOW, WORKFLOW] })).toBe('Delivery replayed. 2 runs started.');
    expect(replayAnnouncement({ outcome: 'no_match', workflowIds: [] })).toBe('Delivery replayed. No run started (no_match).');
  });
});

describe('rule form', () => {
  it('builds a GitHub rule with an actor allowlist and a coding block', () => {
    const built = ruleInput(githubValues({
      actorAllowlist: 'alice, bob[bot]', codingProjectId: PROJECT, codingVerifyCommand: 'npm test', codingBaseBranch: 'main'
    }), 'github');
    expect(built.errors).toEqual({});
    expect(built.body?.match).toEqual({ repository: 'acme/app', events: ['issues'], label: 'agent', ignoreBots: true, actorAllowlist: ['alice', 'bob[bot]'] });
    expect(built.body?.action.coding).toEqual({ projectId: PROJECT, verifyCommand: 'npm test', baseBranch: 'main' });
    expect(built.body?.action.budget.maxCostMicros).toBe(2_000_000);
    expect(built.body?.enabled).toBe(false);
  });

  it('refuses coding for a non-GitHub rule and partial coding blocks', () => {
    const linear = ruleInput(githubValues({ checkoutRepository: 'acme/app', codingProjectId: PROJECT, codingVerifyCommand: 'npm test', codingBaseBranch: 'main' }), 'linear');
    expect(linear.errors.codingProjectId).toMatch(/only for GitHub/);
    const partial = ruleInput(githubValues({ codingProjectId: PROJECT }), 'github');
    expect(partial.errors.codingVerifyCommand).toBeDefined();
    expect(partial.errors.codingBaseBranch).toBeDefined();
    expect(ruleInput(githubValues({ codingProjectId: PROJECT, codingVerifyCommand: 'npm test; rm -rf /', codingBaseBranch: 'agent/x' }), 'github').errors)
      .toMatchObject({ codingVerifyCommand: expect.any(String), codingBaseBranch: expect.any(String) });
  });

  it('rejects malformed actor logins and limits out of range', () => {
    const built = ruleInput(githubValues({ actorAllowlist: 'not a login!', ttlSeconds: '5', maxConcurrent: '9', maxCostUsd: '101' }), 'github');
    expect(Object.keys(built.errors).sort()).toEqual(['actorAllowlist', 'maxConcurrent', 'maxCostUsd', 'ttlSeconds']);
    expect(built.body).toBeUndefined();
  });

  it('builds a Jira state trigger and needs a checkout repository', () => {
    const values = githubValues({ projectKey: 'ENG', trigger: 'status_changed', toState: 'In Progress', checkoutRepository: 'acme/app' });
    const built = ruleInput(values, 'jira');
    expect(built.errors).toEqual({});
    expect(built.body?.match).toEqual({ provider: 'jira', projectKey: 'ENG', trigger: 'status_changed', toStatus: 'In Progress', ignoreBots: true });
    expect(built.body?.action.repository).toBe('acme/app');
    expect(ruleInput({ ...values, checkoutRepository: '' }, 'jira').errors.checkoutRepository).toBeDefined();
  });

  it('round-trips a stored rule and fences the update on its generation', () => {
    const rule = {
      id: RULE, connectionId: CONNECTION, name: 'Triage', enabled: true, generation: 4,
      match: { repository: 'acme/app', events: ['pull_request'], label: 'agent', ignoreBots: false },
      action: { profileId: 'default', instructions: 'Go', proxyOperations: ['files_read'], budget: { ttlSeconds: 600, maxInputTokens: 10, maxOutputTokens: 10, maxCostMicros: 500_000 }, publishComment: true, cooldownSeconds: 0, maxConcurrent: 2 }
    } as unknown as AutomationRule;
    const values = ruleFormValues(rule);
    expect(values).toMatchObject({ enabled: true, events: ['pull_request'], ignoreBots: false, maxCostUsd: '0.5', cooldownSeconds: '0', maxConcurrent: '2' });
    const built = ruleInput(values, 'github');
    expect(ruleUpdateInput(rule, built.body!)).toMatchObject({ expectedGeneration: 4, enabled: true, action: { proxyOperations: ['files_read'], publishComment: true } });
  });

  it('builds a preview sample for the rule provider', () => {
    const rule = { id: RULE, connectionId: CONNECTION, match: { repository: 'acme/app', events: ['issues'], label: 'agent' }, action: {} } as unknown as AutomationRule;
    const values = previewFormValues(rule);
    expect(previewSample(values, 'github').errors.senderLogin).toBeDefined();
    expect(previewSample({ ...values, senderLogin: 'octocat' }, 'github').body)
      .toEqual({ event: 'issues', repository: 'acme/app', label: 'agent', senderLogin: 'octocat', senderType: 'User' });
  });
});

describe('connection forms', () => {
  it('sends the Linear signing secret only when one is typed, and validates it', () => {
    const base = { ...CONNECTION_DEFAULTS, name: 'Linear', provider: 'linear' as const };
    expect(connectionInput(base).body).toEqual({ provider: 'linear', name: 'Linear' });
    expect(connectionInput({ ...base, signingSecret: ` ${LINEAR_SECRET} ` }).body).toEqual({ provider: 'linear', name: 'Linear', signingSecret: LINEAR_SECRET });
    expect(connectionInput({ ...base, signingSecret: 'too short' }).errors.signingSecret).toBe(signingSecretMessage);
  });

  it('never reads a field of another provider', () => {
    const built = connectionInput({ ...CONNECTION_DEFAULTS, name: 'GH', provider: 'github', signingSecret: LINEAR_SECRET, apiKey: 'lin_api_key_value', apiToken: 'token-value' });
    expect(built.body).toEqual({ provider: 'github', name: 'GH' });
  });

  it('requires a Jira https origin and the email and token together', () => {
    const base = { ...CONNECTION_DEFAULTS, name: 'Jira', provider: 'jira' as const };
    expect(connectionInput({ ...base, baseUrl: 'https://acme.atlassian.net' }).body).toEqual({ provider: 'jira', name: 'Jira', baseUrl: 'https://acme.atlassian.net' });
    expect(connectionInput({ ...base, baseUrl: 'http://acme.atlassian.net/path' }).errors.baseUrl).toBeDefined();
    expect(connectionInput({ ...base, baseUrl: 'https://acme.atlassian.net', email: 'a@b.co' }).errors.apiToken).toBeDefined();
  });

  it('treats an empty rotate secret as "generate one"', () => {
    expect(rotateSigningSecret('  ')).toEqual({});
    expect(rotateSigningSecret(LINEAR_SECRET)).toEqual({ signingSecret: LINEAR_SECRET });
    expect(rotateSigningSecret('has a space in it ok')).toEqual({ error: signingSecretMessage });
  });

  it('builds outbound credentials per provider', () => {
    expect(credentialsInput({ apiKey: 'lin_api_12345678', email: '', apiToken: '' }, 'linear').body).toEqual({ apiKey: 'lin_api_12345678' });
    expect(credentialsInput({ apiKey: '', email: 'a@b.co', apiToken: 'token-123456' }, 'jira').body).toEqual({ email: 'a@b.co', apiToken: 'token-123456' });
    expect(credentialsInput({ apiKey: 'x', email: '', apiToken: '' }, 'github').errors.provider).toBeDefined();
  });
});
