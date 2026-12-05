import {
  api,
  setNavigationSignal,
  listModelCredentials,
  createModelCredential,
  rotateModelCredential,
  deleteModelCredential,
  listModelProfiles,
  createModelProfile,
  updateModelProfile,
  activateModelProfile,
  disableModelProfile,
  deleteModelProfile,
  getModelConfigStatus,
  listModelProviders,
  searchModelCatalog,
  refreshModelCatalog,
  verifyModelConnection,
  getModelSpend,
  setModelSpendPolicy,
  deleteModelSpendPolicy,
  listIntegrationCredentials,
  createIntegrationCredential,
  rotateIntegrationCredential,
  deleteIntegrationCredential,
  getTypesafeStatus,
  listKnowledge,
  getKnowledgeItem,
  createKnowledgeItem,
  updateKnowledgeItem,
  deleteKnowledgeItem,
  searchKnowledge,
  getKnowledgeGraph,
  listMcpServers,
  getMcpServer,
  createMcpServer,
  updateMcpServer,
  deleteMcpServer,
  setMcpServerEnabled,
  setMcpServerPermissions,
  testMcpServer,
  refreshMcpServerTools,
  listMcpServerLogs,
  getMcpServerOAuth,
  startMcpServerOAuth,
  disconnectMcpServerOAuth,
  getMcpGatewayEndpoint,
  listGlobalSecrets,
  listAutomationConnections,
  createAutomationConnection,
  updateAutomationConnection,
  rotateAutomationConnectionSecret,
  deleteAutomationConnection,
  listAutomationRules,
  createAutomationRule,
  updateAutomationRule,
  deleteAutomationRule,
  previewAutomationRule,
  listAutomationWorkflows,
  getAutomationWorkflow,
  cancelAutomationWorkflow,
  listAutomationDeliveries,
  replayAutomationDelivery,
  getAutomationHealth,
  getAutomationMetrics
} from './dashboard-api.js';
import {
  escapeHtml,
  launchBlockedByConflicts,
  renderApiKeyIndex, renderArtifactIndex, renderAuditIndex, renderFile, renderFileList, renderGitHub, githubRefusalMessage, GITHUB_USER_AUTHORIZATION_REQUIRED_CODE, GITHUB_USER_AUTHORIZATION_REQUIRED_MESSAGE, renderGlobalSecrets, renderOverview, renderOverviewSkeleton,
  renderChangelog, renderProjectDetail, renderProfile, renderProjectIndex, renderWorkspaceDetail, renderWorkspaceIndex, renderSettings, repositoryName,
  parseRedirectUriLines, redirectPresetState, toggleRedirectPreset, GEMINI_REDIRECT_URI_PATTERN,
  renderKnowledgeIndex, renderKnowledgeDetail, renderKnowledgeGraph, renderMarkdown, renderPaletteResults, profileDisplayName,
  renderMcpServersIndex, renderMcpServerDetail,
  renderSkillsLibraryCards, renderSkillsLibraryRows, renderSkillsRegistryRows,
  renderSkillConflicts,
  renderSkillSetChips, renderSkillSetOptions, renderSkillSetPicker, renderSkillRevisions,
  renderSkillsSkeleton,
  renderImportJobGuidance, isTerminalImportState,
  renderModelsActions, renderGitHubActions, renderMcpActions,
  renderPrimaryAction,
  renderSecondaryAction,
  renderWorkspaceCockpitHeader, renderWorkspaceTabs, renderWorkspaceSummary,
  renderWorkspaceArtifacts, renderWorkspaceActivity, renderFinalizeDialog,
  renderWorkspaceUnavailableTab, workspaceHasAction, workspaceTabAvailable,
  renderAgentsIndex, renderAgentDetail,
  renderRuntimePanel, renderGitPanel,
  renderAutomationPanel, renderDeployPanel, renderSkillRunResult, skillRunApprovalPrompt,
  renderActivityCenter, renderApprovals, grantIsActionable, planIsActionable, renderPackages,
  renderTerminalPanel, renderTerminalsIndex,
  REPOSITORY_SCOPED_TABS, filesHref, isBinaryFileRead, isWholeFileRead, renderRepositoryExplorer, renderRepositoryRequired, renderRepositorySelector, selectedRepository, workspaceTabHref,
  WORKSPACE_LIFECYCLE_FIELDS, isWorkspaceLifecycleView, lifecycleDurationLabel, workspaceLifecycleDisplayValue, workspaceLifecycleFieldBounds,
  AUTOMATION_GITHUB_EVENTS, AUTOMATION_PROXY_OPERATIONS, AUTOMATION_SENDER_TYPES, AUTOMATION_WORKFLOW_STATES,
  AUTOMATION_DELIVERY_STATES, AUTOMATION_PUBLISH_STATES, AUTOMATION_PROVIDERS, AUTOMATION_PROVIDER_EVENT_TYPES, AUTOMATION_STATE_TRIGGERS, AUTOMATION_METRICS_WINDOWS,
  automationBlockedState, automationMatchProvider, automationResourceText, automationSectionForPath, renderAutomationBlocked, renderAutomationConnections, renderAutomationDeliveries,
  renderAutomationCredentialsDialog, renderAutomationLoading, renderAutomationMetrics, renderAutomationPreviewDialog, renderAutomationPreviewResult, renderAutomationRuleDialog, renderAutomationRuleMatchFields, renderAutomationRules,
  renderAutomationRunDetail, renderAutomationRuns, renderAutomationSecretPanel, renderAutomationTabs
} from './dashboard-render.js';
import { mountTerminalPane } from './dashboard-terminal.js';
import { createModelWizard, createSpendPanel, renderModelsPage, verificationLabel } from './dashboard-models.js';
import { createAgentPolicyEditor } from './dashboard-policies.js';
import { createTracesView, tracesAvailable } from './dashboard-traces.js';
import { createInboxView, inboxStatus } from './dashboard-inbox.js';
import { agentApprovalDecision, agentApprovalsPending, readAgentApprovals, renderAgentActionApprovals } from './dashboard-action-approvals.js';
import { DASHBOARD_GROUPS, navGroups, navigationPageId, pageById, pageForPath, palettePageCommands } from './dashboard-pages.js';

const focusableSelector = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
const SKILL_ARCHIVE_MAX_BYTES = 8 * 1024 * 1024;

export function trapModalFocus(container, event) {
  if (event.key !== 'Tab') return;
  const items = [...container.querySelectorAll(focusableSelector)].filter((item) => !item.hidden);
  if (!items.length) { event.preventDefault(); container.focus(); return; }
  const first = items[0]; const last = items.at(-1);
  if (event.shiftKey && event.target === first) { event.preventDefault(); last.focus(); }
  else if (!event.shiftKey && event.target === last) { event.preventDefault(); first.focus(); }
}

export function createModalController({ panel, backgrounds, trigger, initialFocus, onOpen, onClose }) {
  let active = false;
  const keydown = (event) => {
    if (event.key === 'Escape') { event.preventDefault(); close(); return; }
    trapModalFocus(panel, event);
  };
  function open() {
    if (active) return;
    active = true;
    for (const element of backgrounds) element.inert = true;
    panel.hidden = false; panel.setAttribute('role', 'dialog'); panel.setAttribute('aria-modal', 'true');
    panel.addEventListener('keydown', keydown); onOpen?.();
    (initialFocus() ?? panel).focus({ preventScroll: true });
  }
  function close() {
    if (!active) return;
    active = false;
    panel.removeEventListener('keydown', keydown); panel.removeAttribute('role'); panel.removeAttribute('aria-modal'); panel.hidden = true;
    for (const element of backgrounds) element.inert = false;
    onClose?.(); trigger.focus({ preventScroll: true });
  }
  return { open, close, get active() { return active; } };
}

export function backdropHit(event, bounds) {
  if (!bounds) return true;
  return event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom;
}

/**
 * Dismiss a modal `<dialog>` when the operator taps or clicks the backdrop.
 * The coordinate check keeps clicks on the dialog's own padding from closing it,
 * and the pointerdown guard ignores a drag that started inside the dialog.
 */
export function dismissOnBackdrop(dialog, dismiss) {
  const bounds = () => (typeof dialog.getBoundingClientRect === 'function' ? dialog.getBoundingClientRect() : undefined);
  let armed = false;
  dialog.addEventListener('pointerdown', (event) => { armed = event.target === dialog && backdropHit(event, bounds()); });
  dialog.addEventListener('click', (event) => {
    if (!armed) return;
    armed = false;
    if (event.target === dialog && backdropHit(event, bounds())) dismiss();
  });
}

export function createAsyncDialogController({ dialog, cancelButton, actionButton, status, reportError }) {
  let submitting = false; let options; let invoker;
  const restore = () => invoker?.focus({ preventScroll: true });
  function open(next, source) {
    options = next; invoker = source; actionButton.textContent = options.label; status.textContent = '';
    dialog.showModal(); cancelButton.focus();
  }
  // `onCancel` lets an action release what it reserved when the owner declines it.
  function cancel() { if (!submitting && dialog.open) { dialog.close(); restore(); options?.onCancel?.(); } }
  async function submit() {
    if (submitting || !dialog.open) return;
    submitting = true; dialog.setAttribute('aria-busy', 'true'); cancelButton.disabled = true; actionButton.disabled = true;
    actionButton.textContent = options.pendingLabel; status.textContent = options.pendingLabel;
    try { await options.action(); if (dialog.open) dialog.close(); }
    catch (error) { if (dialog.open) dialog.close(); restore(); reportError(error); }
    finally {
      submitting = false; dialog.removeAttribute('aria-busy'); cancelButton.disabled = false; actionButton.disabled = false;
      actionButton.textContent = options.label; status.textContent = '';
    }
  }
  dialog.addEventListener('cancel', (event) => { event.preventDefault(); cancel(); });
  cancelButton.addEventListener('click', cancel); actionButton.addEventListener('click', () => void submit());
  return { open, cancel, submit, get submitting() { return submitting; } };
}

/**
 * The grant a skill run is waiting on, or undefined for any other failure. The runner mints a
 * single-use grant bound to the skill, script and digest; the page keeps its id only in the
 * closure that approves and retries it, never in storage or the URL.
 */
export function skillApprovalRequest(error) {
  const grant = error?.code === 'privilege_approval_required' ? error.grantRequest : undefined;
  return typeof grant?.grantId === 'string' && grant.grantId ? grant : undefined;
}

/** A skill script that ran and exited non-zero: its bounded result, or undefined for any other error. */
export function skillRunFailure(error) {
  return error?.code === 'execution_failed' && error.data && typeof error.data === 'object' ? error.data : undefined;
}

export function conflictRecovery(localContent, actions) {
  return { reviewLatest: () => actions.reviewLatest(), copyChanges: () => actions.copyChanges(localContent), cancel: () => actions.cancel() };
}

const GITHUB_STATE_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;
const GITHUB_CODE_PATTERN = /^[A-Za-z0-9_.-]{1,256}$/;
const GITHUB_INSTALLATION_PATTERN = /^[1-9][0-9]{0,19}$/;

/**
 * Classifies GitHub's callback query. Precedence: code, error, installation+state,
 * installation alone, nothing. Raw error text/descriptions are never returned.
 */
export function githubCallbackParameters(search) {
  const parameters = new URLSearchParams(search);
  const state = parameters.get('state');
  const code = parameters.get('code');
  const installationId = parameters.get('installation_id');
  const validState = state !== null && GITHUB_STATE_PATTERN.test(state);
  const validInstallation = installationId !== null && GITHUB_INSTALLATION_PATTERN.test(installationId);
  if (code !== null) {
    return validState && GITHUB_CODE_PATTERN.test(code) ? { kind: 'complete', state, code } : { kind: 'malformed' };
  }
  if (parameters.has('error')) {
    const error = parameters.get('error');
    return { kind: 'refused', reason: error === 'access_denied' || error === 'redirect_uri_mismatch' ? error : 'other' };
  }
  if (validInstallation && validState) return { kind: 'authorize', installationId, state };
  if (validInstallation) return { kind: 'verify', installationId };
  return { kind: 'none' };
}

/**
 * Acts on a classified GitHub callback and returns what the page must show: the GitHub status, and a
 * notice when something needs the operator's attention. Resolves `{ redirected: true }` once the
 * browser was sent to GitHub. Dependencies are injected so the flow can be exercised without a DOM.
 *
 * - OAuth return: complete the connection.
 * - Fresh install: authorize with the setup state; an expired or invalid state (403) falls back to
 *   the Verify prompt for the same installation instead of ending in an error.
 * - Already-installed App (no state): a Verify prompt, unless this identity already has the
 *   installation, which needs no user proof and is reconciled instead.
 */
export async function resolveGitHubCallback({ callback, origin, read, post, authorize, announce, reportError, showPending }) {
  let notice;
  if (callback.kind === 'complete') {
    showPending();
    try {
      await post('/github/complete', { state: callback.state, code: callback.code });
      announce('GitHub connection completed.');
    } catch (error) {
      notice = { kind: 'message', text: error instanceof Error ? error.message : 'GitHub connection failed.' };
      reportError(error);
    }
  } else if (callback.kind === 'malformed') {
    notice = { kind: 'message', text: 'The GitHub authorization callback was malformed. Start the connection again.' };
  } else if (callback.kind === 'refused') {
    notice = { kind: 'message', text: githubRefusalMessage(callback.reason, origin) };
  } else if (callback.kind === 'authorize') {
    showPending();
    try {
      await authorize({ installationId: callback.installationId, state: callback.state });
      return { redirected: true };
    } catch (error) {
      // Only the runner's own refusal means the state expired; a BFF 403 (origin, session, CSRF) is a real error.
      if (error?.status === 403 && error?.code === 'forbidden') {
        notice = { kind: 'verify', installationId: callback.installationId, expired: true };
      } else {
        notice = { kind: 'message', text: error instanceof Error ? error.message : 'GitHub authorization failed.' };
        reportError(error);
      }
    }
  } else if (callback.kind === 'verify') {
    notice = { kind: 'verify', installationId: callback.installationId };
  }
  let result = await read();
  if (notice?.kind === 'verify') {
    const bound = [result.data.installation, ...(result.data.installations ?? [])].some((item) => item && String(item.installationId) === notice.installationId);
    if (bound) {
      try {
        await post('/github/reconcile', { installationId: notice.installationId });
        announce('GitHub installation reconciled.');
        result = await read();
      } catch (error) { reportError(error); }
      notice = undefined;
    } else {
      notice = { ...notice, unavailable: result.data.userAuthorizationConfigured === false };
    }
  }
  return { redirected: false, status: result.data, notice };
}

export function resetWriteOnlyFields(form) {
  for (const field of form.querySelectorAll('input[data-write-only]')) field.value = '';
}

/*
 * Automation form checks mirror `packages/contracts/src/automations-api.ts` so an operator
 * sees a field-level message before a round trip. The runner re-validates every field;
 * these are guidance, not the boundary.
 */
const AUTOMATION_REPOSITORY = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
const AUTOMATION_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\[bot\])?$/;
const AUTOMATION_PROFILE_ID = /^[A-Za-z0-9._-]{1,80}$/;
const AUTOMATION_CONNECTION_ID = /^whc_[a-f0-9]{32}$/;
const automationRepositoryValid = (value) => AUTOMATION_REPOSITORY.test(value) && !value.endsWith('.git') && !value.split('/')[1].startsWith('.');
const automationLabelValid = (value) => value.length >= 1 && value.length <= 100 && !/[\0\r\n]/.test(value);
const automationInteger = (raw, min, max) => {
  const text = String(raw ?? '').trim();
  if (!/^\d+$/.test(text)) return undefined;
  const value = Number(text);
  return Number.isSafeInteger(value) && value >= min && value <= max ? value : undefined;
};
const automationField = (values, name) => String(values.get(name) ?? '');

const AUTOMATION_PROVIDER_ACTOR = /^[^\s\0]{1,254}$/;
/** Linear state and Jira status names follow the label rule: one line, up to 100 characters. */
const automationStateValid = automationLabelValid;
const AUTOMATION_PROVIDER_IDS = AUTOMATION_PROVIDERS.map(([id]) => id);

/** The rule's match for one provider's form fields, mirroring that provider's match schema. */
function automationRuleMatch(values, provider, errors) {
  const label = automationField(values, 'label').trim();
  const actors = automationField(values, 'actorAllowlist').split(/[\s,]+/).filter(Boolean);
  const actorFilters = () => ({ ignoreBots: values.has('ignoreBots'), ...(actors.length ? { actorAllowlist: actors } : {}) });
  if (provider === 'github') {
    const repository = automationField(values, 'repository').trim();
    if (!automationRepositoryValid(repository)) errors.repository = 'Enter the repository as owner/name, without .git.';
    const knownEvents = AUTOMATION_GITHUB_EVENTS.map(([id]) => id);
    const events = [...new Set(values.getAll('events').map(String))].filter((event) => knownEvents.includes(event));
    if (!events.length) errors.events = 'Choose at least one event.';
    if (!automationLabelValid(label)) errors.label = 'Enter the label name, up to 100 characters on one line.';
    if (actors.length > 50 || actors.some((login) => !AUTOMATION_LOGIN.test(login))) errors.actorAllowlist = 'List up to 50 GitHub logins separated by commas.';
    return { repository, events, label, ...actorFilters() };
  }
  if (provider === 'custom') {
    const event = automationField(values, 'event').trim();
    if (!/^[A-Za-z0-9._:-]{1,64}$/.test(event)) errors.event = 'Enter an event name of letters, digits and . _ : - (up to 64).';
    if (label && !automationLabelValid(label)) errors.label = 'Enter the label name, up to 100 characters on one line.';
    return { provider, event, ...(label ? { label } : {}) };
  }
  const jira = provider === 'jira';
  const stateTrigger = AUTOMATION_STATE_TRIGGERS[provider][0];
  const trigger = automationField(values, 'trigger') === stateTrigger ? stateTrigger : 'label_added';
  const target = automationField(values, 'toState').trim();
  if (trigger === 'label_added' && !automationLabelValid(label)) errors.label = 'Enter the label name, up to 100 characters on one line.';
  if (trigger !== 'label_added' && target && !automationStateValid(target)) errors.toState = 'Enter a state name, up to 100 characters on one line.';
  if (actors.length > 50 || actors.some((actor) => !AUTOMATION_PROVIDER_ACTOR.test(actor))) errors.actorAllowlist = 'List up to 50 actors separated by commas.';
  const condition = trigger === 'label_added' ? { label } : (target ? { [jira ? 'toStatus' : 'toState']: target } : {});
  if (jira) {
    const projectKey = automationField(values, 'projectKey').trim();
    if (!/^[A-Za-z][A-Za-z0-9_]{0,19}$/.test(projectKey)) errors.projectKey = 'Enter the Jira project key, such as ENG.';
    return { provider, projectKey, trigger, ...condition, ...actorFilters() };
  }
  const teamKey = automationField(values, 'teamKey').trim();
  if (teamKey && !/^[A-Za-z0-9_]{1,16}$/.test(teamKey)) errors.teamKey = 'Enter the Linear team key, such as ENG, or leave it empty.';
  return { provider, ...(teamKey ? { teamKey } : {}), trigger, ...condition, ...actorFilters() };
}

/**
 * The rule create body for a form's values (`FormData` or anything with `get`, `getAll`
 * and `has`), or the field errors that block it. Keys of `errors` are form field names.
 * `provider` is the rule's connection provider; it selects the match fields read.
 */
export function automationRuleInput(values, provider = 'github') {
  const errors = {};
  const name = automationField(values, 'name').trim();
  if (!name || name.length > 100) errors.name = 'Enter a rule name of 1 to 100 characters.';
  const connectionId = automationField(values, 'connectionId');
  if (!AUTOMATION_CONNECTION_ID.test(connectionId)) errors.connectionId = 'Choose a connection.';
  if (!AUTOMATION_PROVIDER_IDS.includes(provider)) errors.connectionId = 'Choose a connection.';
  const match = AUTOMATION_PROVIDER_IDS.includes(provider) ? automationRuleMatch(values, provider, errors) : undefined;
  const checkoutRepository = provider === 'github' ? '' : automationField(values, 'checkoutRepository').trim();
  if (provider !== 'github' && !automationRepositoryValid(checkoutRepository)) errors.checkoutRepository = 'Enter the GitHub repository to check out as owner/name, without .git.';
  const ref = automationField(values, 'ref').trim();
  if (ref && (ref.length > 200 || !/^[A-Za-z0-9._/-]+$/.test(ref) || ref.startsWith('-') || ref.includes('..'))) errors.ref = 'Enter a branch or tag name, or leave it empty for the default branch.';
  const profileId = automationField(values, 'profileId');
  if (!AUTOMATION_PROFILE_ID.test(profileId)) errors.profileId = 'Choose a model profile.';
  const instructions = automationField(values, 'instructions');
  if (!instructions.trim() || instructions.length > 16_000 || instructions.includes('\0')) errors.instructions = 'Enter instructions of up to 16,000 characters.';
  const proxyOperations = [...new Set(values.getAll('proxyOperations').map(String))].filter((operation) => AUTOMATION_PROXY_OPERATIONS.includes(operation));
  if (!proxyOperations.length) errors.proxyOperations = 'Allow at least one operation.';
  const ttlSeconds = automationInteger(values.get('ttlSeconds'), 60, 7_200);
  if (ttlSeconds === undefined) errors.ttlSeconds = 'Enter a time limit from 60 to 7200 seconds.';
  const maxInputTokens = automationInteger(values.get('maxInputTokens'), 1, 2_000_000);
  if (maxInputTokens === undefined) errors.maxInputTokens = 'Enter an input token limit from 1 to 2,000,000.';
  const maxOutputTokens = automationInteger(values.get('maxOutputTokens'), 1, 2_000_000);
  if (maxOutputTokens === undefined) errors.maxOutputTokens = 'Enter an output token limit from 1 to 2,000,000.';
  const costText = automationField(values, 'maxCostUsd').trim();
  const costUsd = Number(costText);
  const maxCostMicros = costText !== '' && Number.isFinite(costUsd) ? Math.round(costUsd * 1_000_000) : Number.NaN;
  if (!(maxCostMicros >= 0 && maxCostMicros <= 100_000_000)) errors.maxCostUsd = 'Enter a cost limit from 0 to 100 USD.';
  const cooldownSeconds = automationInteger(values.get('cooldownSeconds'), 0, 86_400);
  if (cooldownSeconds === undefined) errors.cooldownSeconds = 'Enter a cooldown from 0 to 86400 seconds.';
  const maxConcurrent = automationInteger(values.get('maxConcurrent'), 1, 5);
  if (maxConcurrent === undefined) errors.maxConcurrent = 'Enter from 1 to 5 concurrent runs.';
  const coding = automationCodingInput(values, errors);
  if (Object.keys(errors).length) return { errors };
  return {
    errors: {},
    body: {
      connectionId,
      name,
      enabled: values.has('enabled'),
      match,
      action: {
        ...(checkoutRepository ? { repository: checkoutRepository } : {}),
        ...(ref ? { ref } : {}),
        profileId,
        instructions,
        proxyOperations,
        budget: { ttlSeconds, maxInputTokens, maxOutputTokens, maxCostMicros },
        publishComment: values.has('publishComment'),
        cooldownSeconds,
        maxConcurrent,
        ...(coding ? { coding } : {})
      }
    }
  };
}

/**
 * The optional coding block: all three fields or none. The runner validates it again; these checks only
 * keep an obviously invalid value from reaching it. An edit that leaves the fields filled keeps coding on.
 */
function automationCodingInput(values, errors) {
  const projectId = automationField(values, 'codingProjectId').trim();
  const verifyCommand = automationField(values, 'codingVerifyCommand').trim();
  const baseBranch = automationField(values, 'codingBaseBranch').trim();
  if (!projectId && !verifyCommand && !baseBranch) return undefined;
  if (!/^prj_[A-Za-z0-9_-]{20,80}$/.test(projectId)) errors.codingProjectId = 'Enter the policy project id (prj_…).';
  if (verifyCommand.length > 512 || !/^[A-Za-z0-9._:@/=+-]+(?: [A-Za-z0-9._:@/=+-]+)*$/.test(verifyCommand)) {
    errors.codingVerifyCommand = 'Enter the verify command as plain words separated by single spaces, without shell syntax.';
  }
  if (baseBranch.length > 200 || !/^[A-Za-z0-9._/-]+$/.test(baseBranch) || baseBranch.startsWith('-') || baseBranch.includes('..') || baseBranch.startsWith('agent/')) {
    errors.codingBaseBranch = 'Enter the base branch name, for example main. It cannot be an agent/ branch.';
  }
  return { projectId, verifyCommand, baseBranch };
}

/** The rule update body: the full replacement match and action plus the generation the form loaded. */
export function automationRuleUpdateInput(rule, body) {
  return { expectedGeneration: Number(rule.generation), name: body.name, enabled: body.enabled, match: body.match, action: body.action };
}

/**
 * The sample delivery a "Test event" form describes, or the field errors that block it. GitHub
 * keeps its original sample shape; the other providers send the normalized sample.
 */
export function automationPreviewSample(values, provider = 'github') {
  const errors = {};
  const label = automationField(values, 'label').trim();
  if (provider === 'github') {
    const event = automationField(values, 'event');
    if (!AUTOMATION_GITHUB_EVENTS.some(([id]) => id === event)) errors.event = 'Choose an event.';
    const repository = automationField(values, 'repository').trim();
    if (!automationRepositoryValid(repository)) errors.repository = 'Enter the repository as owner/name, without .git.';
    if (!automationLabelValid(label)) errors.label = 'Enter the label name, up to 100 characters on one line.';
    const senderLogin = automationField(values, 'senderLogin').trim();
    if (!AUTOMATION_LOGIN.test(senderLogin)) errors.senderLogin = 'Enter a GitHub login.';
    const senderType = automationField(values, 'senderType') || 'User';
    if (!AUTOMATION_SENDER_TYPES.includes(senderType)) errors.senderType = 'Choose a sender type.';
    if (Object.keys(errors).length) return { errors };
    return { errors: {}, sample: { event, repository, label, senderLogin, senderType } };
  }
  const eventType = automationField(values, 'eventType');
  if (!(AUTOMATION_PROVIDER_EVENT_TYPES[provider] ?? []).includes(eventType)) errors.eventType = 'Choose an event type.';
  const scope = automationField(values, 'scope').trim();
  if (!scope || scope.length > 200) errors.scope = 'Enter the team key, project key or event name, up to 200 characters.';
  if (label && !automationLabelValid(label)) errors.label = 'Enter the label name, up to 100 characters on one line.';
  const fromState = automationField(values, 'fromState').trim();
  if (fromState && !automationStateValid(fromState)) errors.fromState = 'Enter a state name, up to 100 characters on one line.';
  const toState = automationField(values, 'toState').trim();
  if (toState && !automationStateValid(toState)) errors.toState = 'Enter a state name, up to 100 characters on one line.';
  const login = automationField(values, 'actorLogin').trim();
  if (!AUTOMATION_PROVIDER_ACTOR.test(login)) errors.actorLogin = 'Enter the actor id, email or login, without spaces.';
  if (Object.keys(errors).length) return { errors };
  return {
    errors: {},
    sample: {
      provider, eventType, scope,
      ...(label ? { label } : {}), ...(fromState ? { fromState } : {}), ...(toState ? { toState } : {}),
      actor: { login, isBot: values.has('actorIsBot') }
    }
  };
}

const AUTOMATION_OUTBOUND_CREDENTIAL = /^[\x21-\x7E]{8,1024}$/;

/**
 * The connection create body for the New connection form, mirroring
 * `AutomationConnectionCreateInputSchema`. Credentials are sent once and never read back.
 */
export function automationConnectionInput(values) {
  const errors = {};
  const name = automationField(values, 'name').trim();
  if (!name || name.length > 100) errors.name = 'Enter a connection name of 1 to 100 characters.';
  const provider = automationField(values, 'provider') || 'github';
  if (!AUTOMATION_PROVIDER_IDS.includes(provider)) errors.provider = 'Choose a provider.';
  const credential = (field) => {
    const value = automationField(values, field).trim();
    if (value && !AUTOMATION_OUTBOUND_CREDENTIAL.test(value)) errors[field] = 'Enter the credential as 8 to 1024 printable characters without spaces.';
    return value;
  };
  let extra = {};
  if (provider === 'linear') {
    const apiKey = credential('apiKey');
    extra = apiKey ? { apiKey } : {};
  } else if (provider === 'jira') {
    const baseUrl = automationField(values, 'baseUrl').trim();
    let origin = '';
    try {
      const url = new URL(baseUrl);
      if (url.protocol === 'https:' && !url.username && !url.password && !url.port && url.pathname === '/' && !url.search && !url.hash) origin = url.origin;
    } catch { /* reported below */ }
    if (!origin) errors.baseUrl = 'Enter the Jira site as an https origin, such as https://example.atlassian.net.';
    const email = automationField(values, 'email').trim();
    if (email && (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) errors.email = 'Enter the Jira account email.';
    const apiToken = credential('apiToken');
    if (Boolean(email) !== Boolean(apiToken)) errors.apiToken = 'Set the account email and API token together, or leave both empty.';
    extra = { baseUrl: origin, ...(email ? { email } : {}), ...(apiToken ? { apiToken } : {}) };
  }
  if (Object.keys(errors).length) return { errors };
  return { errors: {}, body: { provider, name, ...extra } };
}

/**
 * The `connection_update` fields for the Outbound credentials form, mirroring
 * `AutomationConnectionUpdateInputSchema`: a Linear key, or a Jira email and token set together.
 * The caller adds the generation it loaded.
 */
export function automationCredentialsInput(values, provider) {
  const errors = {};
  const credential = (field) => {
    const value = automationField(values, field).trim();
    if (!AUTOMATION_OUTBOUND_CREDENTIAL.test(value)) errors[field] = 'Enter the credential as 8 to 1024 printable characters without spaces.';
    return value;
  };
  if (provider === 'linear') {
    const apiKey = credential('apiKey');
    return Object.keys(errors).length ? { errors } : { errors: {}, body: { apiKey } };
  }
  if (provider !== 'jira') return { errors: { provider: 'Only Linear and Jira connections have an outbound credential.' } };
  const email = automationField(values, 'email').trim();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) errors.email = 'Enter the Jira account email.';
  const apiToken = credential('apiToken');
  return Object.keys(errors).length ? { errors } : { errors: {}, body: { email, apiToken } };
}

/**
 * Wires the one-time signing-secret reveal. The secret is written into the read-only
 * field here, never rendered as markup, and cleared when the operator dismisses it.
 */
export function bindAutomationSecretReveal({ secret, secretField, urlField, copySecretButton, copyUrlButton, dismissButton, status, clipboard, onDismiss }) {
  if (typeof secret !== 'string' || !secret) throw new Error('The signing secret was unavailable. Rotate the secret to get a new one.');
  secretField.value = secret;
  const copy = async (field, label) => {
    try {
      await clipboard.writeText(field.value);
      status.textContent = `${label} copied.`;
    } catch {
      status.textContent = `${label} could not be copied. Select it and copy it manually.`;
    }
  };
  copySecretButton.addEventListener('click', () => void copy(secretField, 'Secret'));
  copyUrlButton.addEventListener('click', () => void copy(urlField, 'Webhook URL'));
  dismissButton.addEventListener('click', () => {
    secretField.value = '';
    status.textContent = '';
    onDismiss?.();
  });
}

/**
 * The create or update body for the MCP server dialog. `McpGatewayUpdateInputSchema` is strict and has
 * no `enabled`, so an edit must omit it: a changed state is applied through its own lane
 * (`POST /mcp-servers/:id/enabled`) with the generation the update returned. A create still carries it.
 */
export function mcpServerFormInput(values, editing) {
  const description = String(values.description ?? '').trim();
  const payload = {
    name: String(values.name ?? '').trim(),
    ...(description ? { description } : (editing ? { description: null } : {})),
    transport: values.transport,
    endpoint: String(values.endpoint ?? '').trim(),
    headers: values.headers
  };
  if (!editing) payload.enabled = Boolean(values.enabled);
  if (values.oauth) payload.oauth = values.oauth;
  else if (editing) payload.oauth = null;
  return payload;
}

/**
 * The workspace lifecycle write for the edited panel values, or the field errors that block it. Only fields
 * whose value changed are sent, in seconds, with the revision the panel loaded so a concurrent save from
 * elsewhere surfaces as a conflict instead of being overwritten. The runner re-validates every rule here.
 */
export function workspaceLifecycleUpdateInput(view, values, acknowledged) {
  const errors = {};
  const update = { expectedRevision: view.revision };
  const effective = {};
  for (const field of WORKSPACE_LIFECYCLE_FIELDS) {
    const setting = view.settings[field.name];
    effective[field.name] = setting.value;
    const raw = String(values?.[field.name] ?? '').trim();
    if (raw === workspaceLifecycleDisplayValue(field, setting.value)) continue;
    const number = raw === '' ? Number.NaN : Number(raw);
    const bounds = workspaceLifecycleFieldBounds(field, setting);
    if (!Number.isInteger(number) || number < bounds.min || number > bounds.max) {
      errors[field.name] = field.unit === 'count'
        ? `Enter a whole number from ${bounds.min} to ${bounds.max}.`
        : `Enter whole minutes from ${bounds.min} to ${bounds.max}.`;
      continue;
    }
    const next = field.unit === 'count' ? number : number * 60;
    if (next === setting.value) continue;
    update[field.name] = next;
    effective[field.name] = next;
  }
  if (!errors.idleTtlSeconds && !errors.wallTtlSeconds && effective.idleTtlSeconds > effective.wallTtlSeconds) {
    const field = update.wallTtlSeconds !== undefined && update.idleTtlSeconds === undefined ? 'wallTtlSeconds' : 'idleTtlSeconds';
    errors[field] = `The idle timeout (${lifecycleDurationLabel(effective.idleTtlSeconds)}) cannot exceed the default lifetime (${lifecycleDurationLabel(effective.wallTtlSeconds)}).`;
  }
  // Mirrors the runner: an explicit ceiling (edited, a stored override, or the runner environment) may not be
  // below the default lifetime, while a ceiling configured nowhere follows the default lifetime.
  const ceilingSetting = view.settings.maxWallTtlSeconds;
  const ceiling = update.maxWallTtlSeconds
    ?? (ceilingSetting.source === 'setting' ? ceilingSetting.value : ceilingSetting.source === 'environment' ? ceilingSetting.runnerValue : undefined);
  if (!errors.wallTtlSeconds && !errors.maxWallTtlSeconds && ceiling !== undefined && ceiling < effective.wallTtlSeconds) {
    const field = update.wallTtlSeconds !== undefined && update.maxWallTtlSeconds === undefined ? 'wallTtlSeconds' : 'maxWallTtlSeconds';
    errors[field] = `The maximum requestable lifetime (${lifecycleDurationLabel(ceiling)}) cannot be below the default lifetime (${lifecycleDurationLabel(effective.wallTtlSeconds)}).`;
  }
  if (update.recoverableGraceSeconds === 0) {
    if (acknowledged === true) update.acknowledgeImmediateClose = true;
    else errors.acknowledgeImmediateClose = 'Confirm that a grace of 0 closes expired workspaces without a recovery window.';
  }
  const changed = WORKSPACE_LIFECYCLE_FIELDS.some((field) => update[field.name] !== undefined);
  return { errors, body: Object.keys(errors).length || !changed ? undefined : update };
}

/** Clears every override so each field falls back to the runner value the panel shows beside it. */
export function workspaceLifecycleResetInput(view) {
  const idle = view.settings.idleTtlSeconds.runnerValue;
  const wall = view.settings.wallTtlSeconds.runnerValue;
  const ceiling = view.settings.maxWallTtlSeconds.runnerValue;
  if (idle > wall) {
    return { error: `The runner values cannot be restored: the runner idle timeout (${lifecycleDurationLabel(idle)}) exceeds its default lifetime (${lifecycleDurationLabel(wall)}). Fix the runner environment, or keep a Dashboard override.` };
  }
  if (ceiling < wall) {
    return { error: `The runner values cannot be restored: the runner maximum requestable lifetime (${lifecycleDurationLabel(ceiling)}) is below its default lifetime (${lifecycleDurationLabel(wall)}). Fix the runner environment, or keep a Dashboard override.` };
  }
  return { body: { expectedRevision: view.revision, ...Object.fromEntries(WORKSPACE_LIFECYCLE_FIELDS.map((field) => [field.name, null])) } };
}

/** The read-back the status line announces after a save, so the operator hears what the runner stored. */
export function workspaceLifecycleSummary(view) {
  if (!isWorkspaceLifecycleView(view)) return '';
  const { settings } = view;
  return `Effective: up to ${settings.maxActiveWorkspacesPerOwner.value} active per principal, idle ${lifecycleDurationLabel(settings.idleTtlSeconds.value)}, default lifetime ${lifecycleDurationLabel(settings.wallTtlSeconds.value)}, requestable up to ${lifecycleDurationLabel(settings.maxWallTtlSeconds.value)}, grace ${lifecycleDurationLabel(settings.recoverableGraceSeconds.value)}.`;
}

export function apiKeyCreateInput(form) {
  const values = new FormData(form);
  const name = String(values.get('name') ?? '').trim();
  const expiresInDays = Number(values.get('expiryDays'));
  if (!name || name.length > 100 || !Number.isInteger(expiresInDays) || expiresInDays < 1 || expiresInDays > 3650) {
    throw new Error('Enter a key name and an expiry from 1 to 3650 whole days.');
  }
  return { name, expiresInDays };
}

export function createApiKeyRevealController({ dialog, secretField, copyButton, acknowledgeButton, status, clipboard, reportError }) {
  let apiKey; let invoker;
  function clear() { apiKey = undefined; secretField.value = ''; status.textContent = ''; }
  function dismiss(restoreFocus = true) {
    clear();
    if (dialog.open) dialog.close();
    if (restoreFocus) invoker?.focus({ preventScroll: true });
    invoker = undefined;
  }
  function open(value, source) {
    if (typeof value !== 'string' || !/^chm_key_apk_[A-Za-z0-9_-]{24}\.[A-Za-z0-9_-]{43}$/.test(value)) {
      throw new Error('The new API key was unavailable. Create a replacement key.');
    }
    clear(); apiKey = value; invoker = source; secretField.value = value;
    dialog.showModal(); copyButton.focus({ preventScroll: true });
  }
  async function copy() {
    const value = apiKey;
    if (!value) return;
    try {
      await clipboard.writeText(value);
      if (apiKey === value && dialog.open) status.textContent = 'API key copied. Save it before closing this window.';
    } catch {
      dismiss();
      reportError(new Error('The API key could not be copied and was cleared. Create a replacement key.'));
    }
  }
  dialog.addEventListener('cancel', (event) => { event.preventDefault(); dismiss(); });
  copyButton.addEventListener('click', () => void copy());
  acknowledgeButton.addEventListener('click', () => dismiss());
  return { open, copy, dismiss, clear: () => dismiss(false) };
}

export async function submitPatchEdit({ workspaceId, file, oldText, newText, request, onSaved, onConflict, onError, repositoryId = '' }) {
  try {
    await request(`/workspaces/${encodeURIComponent(workspaceId)}/files/content`, {
      method: 'PATCH',
      body: JSON.stringify({ path: file.path, oldText, newText, expectedSha256: file.sha256, ...(repositoryId ? { repositoryId } : {}) })
    });
    await onSaved();
  } catch (error) {
    if (error.status === 409) {
      onConflict({ oldText, newText, copyText: `Text to replace:\n${oldText}\n\nReplacement text:\n${newText}` });
      return;
    }
    onError(error);
  }
}

export async function submitPatchForm({ form, workspaceId, file, request, onSaved, onConflict, onError, repositoryId = '' }) {
  const values = new FormData(form);
  const oldText = String(values.get('oldText') ?? ''); const newText = String(values.get('newText') ?? '');
  const conflictInvoker = form.querySelector('#old-text');
  await submitPatchEdit({
    workspaceId, file, oldText, newText, request, onSaved, repositoryId,
    onConflict: (changes) => onConflict(changes, conflictInvoker), onError
  });
}

/** A dashboard API path with the repository a multi-repository read is scoped to, if any. */
export function withRepository(path, repository = '') {
  if (!repository) return path;
  return `${path}${path.includes('?') ? '&' : '?'}repositoryId=${encodeURIComponent(repository)}`;
}

/** A mutation body for the selected checkout of a multi-repository workspace; unchanged without one. */
export function inRepository(body, repository = '') {
  return repository ? { ...body, repositoryId: repository } : body;
}

export async function renderWorkspaceDrawer({ trigger, detail, content, fetchWorkspace, modal }) {
  // A malformed or relative href must not escape as a raw URL error; the drawer
  // reports one actionable message instead.
  let id;
  try {
    id = new URL(trigger.href, globalThis.location?.origin ?? 'http://localhost').pathname.split('/').at(-1);
  } catch {
    throw new Error('Workspace link could not be resolved.');
  }
  const item = await fetchWorkspace(id);
  content.querySelector('[aria-current="true"]')?.removeAttribute('aria-current');
  trigger.setAttribute('aria-current', 'true');
  insertRendered(detail, renderWorkspaceDetail(item, false, modal));
  const heading = detail.querySelector('#workspace-detail-title');
  if (!heading) throw new Error('Workspace detail heading is unavailable.');
  heading.setAttribute('tabindex', '-1');
  return { id, item, heading };
}
export function parseDotEnv(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  const items = [];
  let comments = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const trimmed = line.trim();
    if (!trimmed) {
      comments = [];
      continue;
    }
    if (trimmed.startsWith('#')) {
      comments.push(trimmed.replace(/^#+\s*/, ''));
      continue;
    }
    let assignment = trimmed;
    if (assignment.startsWith('export ')) {
      assignment = assignment.slice(7).trim();
    }
    const idx = assignment.indexOf('=');
    if (idx <= 0) continue;
    const name = assignment.slice(0, idx).trim();
    let value = assignment.slice(idx + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    const description = comments.length ? comments.join(' / ').slice(0, 500) : null;
    comments = [];
    items.push({ name, value, description });
  }
  return items;
}
/**
 * Browser-side mirror of the reserved-name policy in
 * `packages/contracts/src/secret-policy.ts`, so the form can reject a name
 * before spending a request on it. `GITHUB_TOKEN` and `GH_TOKEN` are
 * deliberately absent: an operator may inject a GitHub credential as a runtime
 * secret to authenticate the executor's `gh` CLI. The parity test in
 * `apps/api/test/dashboard-ui-contract.test.ts` fails if the two lists drift.
 */
export const FORBIDDEN_CLIENT_NAMES = new Set([
  'PATH', 'HOME', 'SHELL', 'USER', 'LOGNAME', 'GIT_CONFIG_NOSYSTEM', 'GIT_TERMINAL_PROMPT',
  'AUTHORIZATION', 'OWNER_ID', 'RUNNER_TOKEN', 'SECRET_KEYRING',
  'SECRET_KEYRING_FILE', 'STATE_DB', 'JOBS_ROOT', 'DOCKER_HOST',
  'LD_PRELOAD', 'LD_LIBRARY_PATH', 'BUILTIN_SKILLS_ROOT'
]);
export const FORBIDDEN_CLIENT_PREFIXES = [
  'HARNESS_', 'CH_', 'CLOUDFLARE_', 'CF_', 'GITHUB_APP_', 'ACCESS_', 'RUNNER_', 'DOCKER_',
  'XDG_', 'NPM_', 'NPM_CONFIG_', 'UV_', 'BUN_', 'PNPM_', 'GIT_', 'LD_'
];

/** Theme cycle order. `system` is represented in the DOM by an absent html[data-theme]. */
export const THEME_ORDER = ['system', 'light', 'dark'];
export const normalizeTheme = (value) => (THEME_ORDER.includes(value) ? value : 'system');

export function nextTheme(current) {
  return THEME_ORDER[(THEME_ORDER.indexOf(normalizeTheme(current)) + 1) % THEME_ORDER.length];
}

export function themeActionLabel(current) {
  const resolved = normalizeTheme(current);
  return `Theme: ${resolved}. Activate to switch to ${nextTheme(resolved)}.`;
}

/**
 * The per-principal limiter allows only 8 concurrent requests for the whole
 * dashboard (apps/api/src/request-security.ts), and a page load already spends
 * most of that. The palette therefore fetches in batches of three and never runs
 * two fan-outs at once.
 */
export const PALETTE_BATCH_SIZE = 3;
export const PALETTE_MAX_PER_SOURCE = 200;
export const PALETTE_MAX_ENTRIES = 1_000;
export const PALETTE_MAX_RENDERED = 50;

/**
 * The indexed sources. Only these keys are read, and per source only the fields
 * named in `paletteEntryFor`. `knowledge` is deliberately absent: its list
 * response carries each item's full content (apps/api/src/dashboard-response.ts)
 * and the schema allows 262144 characters per item, which is far too large for a
 * navigation palette. `audit` is absent because a palette is a navigator, not a
 * log search, and per-environment secrets are absent because that endpoint is
 * N+1 by construction.
 */
export const PALETTE_SOURCE_REQUESTS = [
  { key: 'workspaces', path: '/workspaces?limit=100', rows: 'workspaces', group: 'Workspaces' },
  { key: 'projects', path: '/projects', rows: 'projects', group: 'Projects' },
  { key: 'secrets', path: '/secrets', rows: 'secrets', group: 'Secrets' },
  { key: 'apiKeys', path: '/api-keys', rows: 'keys', group: 'API keys' },
  { key: 'credentials', path: '/provider-credentials', rows: 'credentials', group: 'Models' },
  { key: 'profiles', path: '/agent-model-profiles', rows: 'profiles', group: 'Models' },
  { key: 'artifacts', path: '/artifacts?limit=100', rows: 'artifacts', group: 'Artifacts' }
];

/**
 * Which of the library's three states the current data calls for. A library with no skills and a library
 * whose filters match nothing are different facts with different remedies, so they never share a
 * message, and the count is stated in every state: "0 of 12" is what tells an operator that a filter is
 * responsible rather than the library.
 */
export function skillsLibraryState({ total, visible }) {
  const all = Number.isFinite(total) && total > 0 ? total : 0;
  const shown = Number.isFinite(visible) && visible > 0 ? visible : 0;
  if (all === 0) {
    return {
      kind: 'empty',
      count: 'No skills yet',
      message: 'No skills yet. Import one from Discover, or create a custom skill.',
      action: 'discover',
      actionLabel: 'Discover skills'
    };
  }
  if (shown === 0) {
    return {
      kind: 'no-match',
      count: `0 of ${all} skills`,
      message: 'No skills match the current filters.',
      action: 'clear',
      actionLabel: 'Clear filters'
    };
  }
  const label = all === 1 ? 'skill' : 'skills';
  return {
    kind: 'rows',
    count: shown === all ? `${all} ${label}` : `${shown} of ${all} skills`,
    message: '',
    action: null,
    actionLabel: ''
  };
}

/**
 * Library tab controller: debounced search, selection that drives the bulk bar, and a bulk call whose
 * per-item results decide what stays selected. The server is authoritative, so a row it could not
 * apply keeps its selection and reports its blocker instead of being dropped from the batch, which
 * would silently turn a partial failure into an apparent success.
 */
export function createSkillsLibraryController({ bulkBar, bulkCount, onSearch, onBulk, debounceMs = 300 }) {
  let timer;
  const selected = new Map();

  function renderBulkBar() {
    if (bulkBar) bulkBar.hidden = selected.size === 0;
    if (bulkCount) bulkCount.textContent = `${selected.size} selected`;
  }

  function applyResults(results) {
    for (const result of Array.isArray(results) ? results : []) {
      if (result.ok === true) selected.delete(result.skillId);
      else selected.set(result.skillId, result.error ?? 'unknown');
    }
    renderBulkBar();
    return blockers();
  }

  function blockers() {
    return [...selected.entries()]
      .filter(([, blocker]) => blocker !== undefined)
      .map(([skillId, blocker]) => ({ skillId, blocker }));
  }

  return {
    search(value) {
      if (timer) globalThis.clearTimeout(timer);
      timer = globalThis.setTimeout(() => { timer = undefined; onSearch(value); }, debounceMs);
    },
    pendingSearch() { return timer !== undefined; },
    toggle(skillId, isSelected) {
      if (isSelected) selected.set(skillId, undefined);
      else selected.delete(skillId);
      renderBulkBar();
    },
    selectedIds() { return [...selected.keys()]; },
    blockers,
    applyResults,
    async runBulk(action) {
      const skillIds = [...selected.keys()];
      if (skillIds.length === 0) return [];
      return applyResults(await onBulk(action, skillIds));
    }
  };
}

/**
 * The editor stores instructions and never executes them, so this validation is not a safety control:
 * it rejects input the runner would refuse anyway. A null byte cannot survive the contract, and
 * frontmatter that opens and never closes would produce a skill that resolves but never loads.
 */
export function validateSkillInstructions(text) {
  const value = String(text ?? '');
  if (value.trim() === '') return 'Instructions cannot be empty.';
  if (value.includes('\0')) return 'Instructions cannot contain null bytes.';
  if (/^\s*---\s*\n/.test(value) && value.indexOf('\n---', 3) === -1) return 'Frontmatter opens with --- but never closes.';
  return null;
}

/**
 * Import polling with a bounded attempt count. It stops on a terminal job state and on exhausting the
 * budget, so a job whose runner died leaves the operator with a stopped poller instead of a spinner
 * that never ends.
 */
/**
 * Inserts renderer output by adopting parsed nodes. Browsers parse with DOMParser,
 * which keeps renderer markup off the live tree as a string; the test doubles install
 * their own parser and adoption method, so no raw-HTML assignment lives in this
 * module. Every renderer escapes the values it interpolates.
 */
function insertRendered(element, html) {
  if (!element) return;
  const markup = String(html ?? '');
  // Row markup parsed on its own loses its <tr>/<td> tags (the HTML parser drops them
  // outside a table), so a table section is parsed inside a table and its rows adopted.
  const section = /^(TBODY|THEAD|TFOOT)$/.test(String(element.tagName ?? '')) ? String(element.tagName).toLowerCase() : '';
  const parsed = new globalThis.DOMParser().parseFromString(section ? `<table><${section}>${markup}</${section}></table>` : markup, 'text/html');
  const source = section ? parsed.body.querySelector(section) : parsed.body;
  element.replaceChildren(...(source ?? parsed.body).childNodes);
}

/**
 * The single navigation seam. Every Dashboard navigation target is a same-origin
 * Dashboard path; anything else is refused rather than followed, so a rendered
 * value can never turn into an off-site redirect. Exported for its own test.
 */
export function dashboardNavigationPath(target) {
  const value = String(target ?? '');
  return /^\/dashboard(?:[/?#]|$)/.test(value) ? value : '/dashboard';
}

export function dashboardLinkPath(href, currentHref) {
  try {
    const current = new URL(String(currentHref));
    const target = new URL(String(href), current);
    if (target.origin !== current.origin) return undefined;
    const path = `${target.pathname}${target.search}${target.hash}`;
    return /^\/dashboard(?:[/?#]|$)/.test(path) ? path : undefined;
  } catch {
    return undefined;
  }
}

const DASHBOARD_NAVIGATION_EVENT = 'cloud-harness:navigate';

function navigateTo(target) {
  const path = dashboardNavigationPath(target);
  const current = `${globalThis.location.pathname}${globalThis.location.search}${globalThis.location.hash}`;
  if (path !== current) globalThis.history.pushState({}, '', path);
  globalThis.dispatchEvent(new globalThis.Event(DASHBOARD_NAVIGATION_EVENT));
}

/**
 * Sidebar markup for the page registry. Labels, routes, groups and icons are
 * authored in `dashboard-pages.js` and nowhere else, so navigation cannot drift
 * away from routing again. The icon markup is trusted static SVG from that
 * module; every text value is escaped here.
 */
export function renderSidebarNavMarkup(groups = navGroups()) {
  return groups.map((group) => [
    `<p class="nav-group">${escapeHtml(group.label)}</p>`,
    ...group.pages.map((page) => `<a href="${escapeHtml(page.route)}" data-section="${escapeHtml(page.id)}"${page.feature ? ` data-feature="${escapeHtml(page.feature)}" hidden` : ''}><svg class="nav-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${page.icon}</svg>${escapeHtml(page.label)}${page.id === 'approvals' || page.id === 'inbox' ? `<span class="nav-badge" id="nav-badge-${page.id}" hidden></span>` : ''}</a>`)
  ].join('')).join('');
}

export function createImportPollingController({ fetchJob, onState, isTerminal, intervalMs = 1_500, maxAttempts = 40 }) {
  let attempts = 0;
  let stopped = false;
  let timer;

  async function tick() {
    if (stopped) return;
    attempts += 1;
    const job = await fetchJob();
    onState(job);
    if (stopped) return;
    if (isTerminal(job) || attempts >= maxAttempts) {
      stopped = true;
      return;
    }
    timer = globalThis.setTimeout(() => { void tick(); }, intervalMs);
  }

  return {
    start() { stopped = false; attempts = 0; return tick(); },
    stop() { stopped = true; if (timer) globalThis.clearTimeout(timer); timer = undefined; },
    attempts() { return attempts; },
    running() { return !stopped; }
  };
}

/**
 * Tab controller for the skills page. It keeps `aria-selected` and `tabindex` in step with the visible
 * panel, and enters each tab once so switching back and forth does not re-request what is already on
 * screen.
 */
export function createSkillsTabsController({ tabs, panels, onEnter }) {
  const entered = new Set();
  return {
    select(name) {
      for (const tab of tabs) {
        tab.element.setAttribute('aria-selected', tab.name === name ? 'true' : 'false');
        tab.element.setAttribute('tabindex', tab.name === name ? '0' : '-1');
      }
      for (const panel of panels) panel.element.hidden = panel.name !== name;
      if (!entered.has(name)) {
        entered.add(name);
        if (onEnter) onEnter(name);
      }
    },
    enteredTabs() { return [...entered]; }
  };
}

/**
 * Editor submit. Nothing is executed here, so the failure modes that matter are an input the runner
 * would refuse and a generation conflict. In both cases the draft is kept: discarding an operator's
 * typing because the server moved on would lose work that is still valid against the newer revision.
 *
 * The editor creates a skill. Changing the instructions of an existing one would need a revision the
 * runner does not offer an operation for, so the form does not pretend to do it: metadata edits go
 * through the update operation, and content edits are a new skill until such an operation exists.
 */
export function createSkillEditorController({ slug, displayName, instructions, save }) {
  return {
    async submit() {
      const value = instructions ? instructions.value : '';
      const slugValue = slug ? String(slug.value).trim() : '';
      const nameValue = displayName ? String(displayName.value).trim() : '';
      if (slug && !/^[A-Za-z0-9._-]{1,120}$/.test(slugValue)) {
        return { ok: false, reason: 'invalid', message: 'A slug may contain letters, digits, dot, dash, and underscore.', keepDraft: true };
      }
      const problem = validateSkillInstructions(value);
      if (problem) return { ok: false, reason: 'invalid', message: problem, keepDraft: true };
      try {
        const body = { slug: slugValue, displayName: nameValue, instructions: value, expectedGeneration: 0 };
        return { ok: true, result: await save(body), keepDraft: false };
      } catch (error) {
        const status = error && typeof error === 'object' ? error.status : undefined;
        const message = error instanceof Error ? error.message : 'Save failed.';
        return {
          ok: false,
          reason: status === 409 ? 'conflict' : 'error',
          message: status === 409 ? 'A skill with this slug already exists. Choose another slug.' : message,
          keepDraft: true
        };
      }
    }
  };
}

/**
 * Builds the import request the runner accepts. The source is checked here because the wizard's review
 * step has to show the operator something concrete before anything is fetched, and a mistyped source
 * discovered after a provider round trip costs more than a message beside the field.
 */
export function buildSkillImportRequest({ sourceKind, sourceRef, ref }) {
  const kind = ['skills-sh', 'skillx', 'git'].includes(sourceKind) ? sourceKind : 'skills-sh';
  const value = String(sourceRef ?? '').trim();
  if (value === '') return { ok: false, message: 'Enter the skill source to import.' };
  if (kind !== 'skillx' && !/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(value)) {
    return { ok: false, message: 'Enter the source as owner/repository.' };
  }

  const pinned = String(ref ?? '').trim();
  // The operation takes a full object id, not a branch or tag, so a branch name would be refused by
  // the runner after the wizard claimed to accept it.
  if (pinned !== '' && !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(pinned)) {
    return { ok: false, message: 'A ref has to be a full 40 or 64 character hexadecimal commit id.' };
  }

  return {
    ok: true,
    body: {
      sourceKind: kind,
      sourceRef: value,
      ...(pinned === '' ? {} : { ref: pinned }),
      expectedGeneration: 0
    }
  };
}

/**
 * Launch skill-set selection. Submit stays disabled while a conflict has no override, because the
 * resolver would refuse the launch anyway, and a control that looks available but fails is worse than
 * one that says why it cannot be used yet. The preview is what makes that decision honest: the dialog
 * gates on what launch would actually resolve rather than on a local guess.
 */
export function createLaunchSkillSetController({ submit, loadSets, preview }) {
  let sets = [];
  let chosen = [];
  let overrides = {};
  let conflicts = [];

  function request() {
    return chosen.map((id) => {
      const match = sets.find((set) => set.id === id);
      return { skillSetId: id, expectedGeneration: match ? match.generation : 0 };
    });
  }

  const controller = {
    async load() { sets = (await loadSets()) ?? []; return sets; },
    sets() { return sets; },
    choose(ids) { chosen = [...ids]; return chosen; },
    chosen() { return chosen; },
    conflictList() { return conflicts; },
    overrides() { return overrides; },
    blocked() { return launchBlockedByConflicts(conflicts, overrides); },
    body() { return { skillSets: request(), skillOverrides: overrides }; },
    async resolve(name, revisionId) {
      overrides = { ...overrides, [name]: revisionId };
      return controller.refresh();
    },
    async refresh() {
      const payload = request();
      // Nothing selected means nothing to resolve, so the preview is not asked to describe an empty
      // launch and submit is left available for a workspace with no skill sets.
      const result = payload.length === 0 ? { resolved: [], excluded: [], conflicts: [] } : await preview(payload, overrides);
      conflicts = result.conflicts ?? [];
      const blocked = launchBlockedByConflicts(conflicts, overrides);
      if (submit) submit.disabled = blocked;
      return { ...result, blocked };
    }
  };
  return controller;
}

/**
 * Submits the launch dialog. One launch intent keeps one idempotency key across retries, so a retry
 * after a lost answer replays the same request instead of opening a second workspace; a changed intent
 * gets a fresh key. A submit while one is in flight is ignored, which is what stops a double click from
 * racing two requests before the first answer can disable anything.
 */
export function createOpenWorkspaceController({ values, skills, post, setBusy, setStatus, opened, newKey }) {
  const makeKey = newKey ?? (() => globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`);
  let inFlight = false;
  let launch;
  return {
    get pending() { return inFlight; },
    async submit() {
      if (inFlight) return { ok: false, reason: 'busy' };
      const input = values();
      const repositoryUrl = String(input.repositoryUrl ?? '').trim();
      const ref = String(input.ref ?? '').trim();
      if (!repositoryUrl) {
        setStatus('Enter the repository HTTPS URL.');
        return { ok: false, reason: 'invalid' };
      }
      const chosen = skills();
      const intent = {
        repositoryUrl,
        ...(ref ? { ref } : {}),
        networkProfile: input.networkProfile,
        skillSets: chosen.skillSets,
        skillOverrides: chosen.skillOverrides
      };
      const serialized = JSON.stringify(intent);
      if (launch?.intent !== serialized) launch = { intent: serialized, key: makeKey() };
      inFlight = true;
      setBusy(true);
      setStatus('Launching\u2026');
      try {
        const response = await post({ ...intent, idempotencyKey: launch.key });
        const workspaceId = response?.data?.workspaceId;
        launch = undefined;
        setStatus('');
        if (typeof workspaceId === 'string' && workspaceId) opened(workspaceId);
        return { ok: true, workspaceId };
      } catch (error) {
        setStatus(error instanceof Error && error.message ? error.message : 'The workspace could not be opened.');
        return { ok: false, reason: 'error', error };
      } finally {
        inFlight = false;
        setBusy(false);
      }
    }
  };
}

/**
 * Uploads one skill archive. A second submit while an upload is in flight is ignored, and every
 * per-entry row carries the server's message beside its code, because a bare code such as
 * `archive_invalid` does not tell the operator which entry to fix.
 */
export function createSkillUploadController({ file, maxBytes, post, setBusy, setStatus, setRows, reload }) {
  let inFlight = false;
  return {
    get pending() { return inFlight; },
    async submit() {
      if (inFlight) return { ok: false, reason: 'busy' };
      setRows([]);
      const chosen = file();
      if (!chosen) { setStatus('Choose a .zip archive first.'); return { ok: false, reason: 'invalid' }; }
      if (chosen.size > maxBytes) { setStatus('Archive must be 8 MiB or smaller.'); return { ok: false, reason: 'invalid' }; }
      inFlight = true;
      setBusy(true);
      setStatus(`Uploading ${chosen.name}\u2026`);
      try {
        const response = await post(await chosen.arrayBuffer());
        const rows = Array.isArray(response?.data?.results) ? response.data.results : [];
        const created = rows.filter((row) => row.ok).length;
        setStatus(created === rows.length
          ? `Imported ${created} skill${created === 1 ? '' : 's'}.`
          : `Imported ${created} of ${rows.length}. The rest were reported per entry.`);
        setRows(rows.map((row) => ({
          slug: String(row.slug ?? ''),
          text: row.ok ? 'created' : [String(row.error ?? 'failed'), typeof row.message === 'string' && row.message ? row.message : '']
            .filter(Boolean).join(': ')
        })));
        // The library reloads from the runner rather than assuming the rows it just sent.
        await reload();
        return { ok: true, rows };
      } catch (error) {
        return { ok: false, reason: 'error', error };
      } finally {
        inFlight = false;
        setBusy(false);
      }
    }
  };
}

/**
 * The bulk operation carries one generation for the whole batch, so a caller that selects rows from
 * different generations has to group them. Sending one batch with a single generation would report
 * every other row as a conflict, which looks like a locking problem when it is really a batching one.
 */
export function groupBulkRequests(skills, skillIds) {
  const groups = new Map();
  for (const skillId of Array.isArray(skillIds) ? skillIds : []) {
    const skill = (Array.isArray(skills) ? skills : []).find((candidate) => candidate.id === skillId);
    const generation = skill ? skill.generation : undefined;
    const key = String(generation ?? 'unknown');
    const group = groups.get(key) ?? { generation, skillIds: [] };
    group.skillIds.push(skillId);
    groups.set(key, group);
  }
  return [...groups.values()];
}

/**
 * Body for creating a skill set. A set stores the exact revision of each member, so the builder
 * resolves the current revision of every chosen skill rather than storing a name that could later
 * resolve to different content. A member without a revision is refused here, because the runner would
 * accept the name and only fail when the set is used.
 */
export function buildSkillSetBody({ name, description, skills, selectedIds }) {
  const trimmed = String(name ?? '').trim();
  if (trimmed === '') return { ok: false, message: 'A skill set needs a name.' };
  const ids = Array.isArray(selectedIds) ? selectedIds : [];
  if (ids.length === 0) return { ok: false, message: 'Select at least one skill.' };

  const items = [];
  for (const id of ids) {
    const skill = (Array.isArray(skills) ? skills : []).find((candidate) => candidate.id === id);
    if (!skill || !skill.currentRevisionId) {
      return { ok: false, message: 'Every member needs a skill that has a revision.' };
    }
    items.push({ skillSourceId: id, revisionId: skill.currentRevisionId, name: skill.slug ?? skill.displayName ?? id });
  }

  return { ok: true, body: { name: trimmed, description: String(description ?? ''), items, expectedGeneration: 0 } };
}

/**
 * Palette page commands are registry output, not a second list: a page cannot be
 * navigable yet absent from the palette, and every hint lives beside the page it
 * describes.
 */
export const PALETTE_PAGE_COMMANDS = palettePageCommands();

export function isPaletteHotkey(event) {
  return Boolean(event)
    && Boolean(event.metaKey || event.ctrlKey)
    && !event.altKey
    && typeof event.key === 'string'
    && event.key.toLowerCase() === 'k';
}

export function chunkPaletteRequests(requests) {
  const list = Array.isArray(requests) ? requests : [];
  const batches = [];
  for (let index = 0; index < list.length; index += PALETTE_BATCH_SIZE) batches.push(list.slice(index, index + PALETTE_BATCH_SIZE));
  return batches;
}

function paletteEntryFor(key, group, row) {
  if (!row || typeof row !== 'object') return undefined;
  if (key === 'workspaces') {
    if (!row.workspaceId || !row.repositoryUrl) return undefined;
    return { id: `workspace:${row.workspaceId}`, group, label: repositoryName(row.repositoryUrl), hint: String(row.workspaceId), href: `/dashboard/workspaces/${encodeURIComponent(row.workspaceId)}` };
  }
  if (key === 'projects') {
    if (!row.id || !row.name) return undefined;
    return { id: `project:${row.id}`, group, label: String(row.name), hint: String(row.id), href: `/dashboard/projects/${encodeURIComponent(row.id)}` };
  }
  if (key === 'secrets') {
    // Secret descriptions are unredacted free text and are deliberately never indexed.
    if (!row.name) return undefined;
    return { id: `secret:${row.name}`, group, label: String(row.name), hint: 'Global secret', href: '/dashboard/secrets' };
  }
  if (key === 'apiKeys') {
    if (!row.name) return undefined;
    return { id: `api-key:${row.id ?? row.name}`, group, label: String(row.name), hint: String(row.state ?? 'API key'), href: '/dashboard/api-keys' };
  }
  if (key === 'credentials') {
    if (!row.label) return undefined;
    return { id: `credential:${row.id ?? row.label}`, group, label: String(row.label), hint: String(row.provider ?? 'Provider credential'), href: '/dashboard/models' };
  }
  if (key === 'profiles') {
    const label = row.displayName ?? row.id;
    if (!label) return undefined;
    return { id: `profile:${row.id ?? label}`, group, label: String(label), hint: String(row.id ?? 'Model profile'), href: '/dashboard/models' };
  }
  if (key === 'artifacts') {
    const label = row.logicalName ?? row.artifactId;
    if (!label) return undefined;
    return { id: `artifact:${row.artifactId ?? label}`, group, label: String(label), hint: String(row.artifactId ?? ''), href: '/dashboard/artifacts' };
  }
  return undefined;
}

export function buildPaletteIndex(sources) {
  const provided = sources && typeof sources === 'object' ? sources : {};
  const entries = [...PALETTE_PAGE_COMMANDS];
  for (const request of PALETTE_SOURCE_REQUESTS) {
    const rows = Array.isArray(provided[request.key]) ? provided[request.key] : [];
    let added = 0;
    for (const row of rows) {
      if (added >= PALETTE_MAX_PER_SOURCE || entries.length >= PALETTE_MAX_ENTRIES) break;
      const entry = paletteEntryFor(request.key, request.group, row);
      if (!entry) continue;
      entries.push(entry);
      added += 1;
    }
  }
  return entries
    .slice(0, PALETTE_MAX_ENTRIES)
    .filter((entry) => entry.label.trim().length > 0)
    .map((entry) => ({ ...entry, haystack: `${entry.id} ${entry.label} ${entry.hint} ${entry.group}`.toLowerCase() }));
}

export function rankPaletteMatches(index, query) {
  const entries = Array.isArray(index) ? index : [];
  const term = String(query ?? '').trim().toLowerCase();
  if (!term) return entries.slice(0, PALETTE_MAX_RENDERED);
  const boundaries = [' ', '_', '-', '.', '/'];
  const ranked = [];
  for (const entry of entries) {
    const label = String(entry.label ?? '').toLowerCase();
    const position = label.indexOf(term);
    let rank;
    if (position === 0) rank = 0;
    else if (position > 0 && boundaries.includes(label[position - 1])) rank = 1;
    else if (String(entry.haystack ?? '').includes(term)) rank = 2;
    else continue;
    ranked.push({ rank, entry });
  }
  ranked.sort((left, right) => left.rank - right.rank);
  return ranked.slice(0, PALETTE_MAX_RENDERED).map((item) => item.entry);
}

/**
 * Refresh policy for the command palette index, extracted so it is testable
 * without a DOM.
 *
 * Guarantees:
 * - At most `PALETTE_BATCH_SIZE` requests are in flight at once (sequential batches),
 *   which keeps the fan-out inside the dashboard's per-principal concurrency limit.
 * - Concurrent callers share a single load.
 * - An expired snapshot and an explicit invalidation both re-arm every source, so a
 *   refresh never renews its timestamp without refetching.
 * - A failed source stays pending and is retried on the next load instead of being
 *   cached as an empty list.
 * - An invalidation that lands mid-load supersedes that pass, and the same load
 *   continues until it produces a current-generation index.
 */
export function createPaletteIndexLoader({ requests, fetchRows, buildIndex = buildPaletteIndex, now = Date.now, maxAgeMs = 60_000 }) {
  const sources = {};
  let pending = new Set(requests.map((request) => request.key));
  let index;
  let builtAt = 0;
  let stale = true;
  let generation = 0;
  let inFlight;

  async function load() {
    // `for (;;)` is bounded by external invalidations: a pass repeats only when its
    // generation was superseded, and a failed source returns through the commit
    // path below rather than re-entering.
    for (;;) {
      if (index && !stale && now() - builtAt <= maxAgeMs) return index;
      if (pending.size === 0) pending = new Set(requests.map((request) => request.key));
      const pass = ++generation;
      const wanted = requests.filter((request) => pending.has(request.key));
      const settled = [];
      for (const batch of chunkPaletteRequests(wanted)) {
        settled.push(...await Promise.allSettled(batch.map((request) => fetchRows(request))));
      }
      if (pass !== generation) continue;
      const nextPending = new Set();
      wanted.forEach((request, position) => {
        const outcome = settled[position];
        if (outcome?.status === 'fulfilled' && Array.isArray(outcome.value)) sources[request.key] = outcome.value;
        else nextPending.add(request.key);
      });
      pending = nextPending;
      index = buildIndex(sources);
      builtAt = now();
      stale = pending.size > 0;
      return index;
    }
  }

  return {
    ensure() {
      if (!inFlight) inFlight = load().finally(() => { inFlight = undefined; });
      return inFlight;
    },
    invalidate() {
      // Re-arm every source: `wanted` is derived from `pending`, so marking only
      // `stale` would make invalidation a no-op that re-serves the previous index.
      stale = true;
      pending = new Set(requests.map((request) => request.key));
      generation += 1;
    },
    read() { return index; }
  };
}

export function validateSecretClient(name, value) {
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,99}$/.test(name)) return 'name must be an environment-style identifier';
  const upper = name.toUpperCase();
  if (FORBIDDEN_CLIENT_NAMES.has(upper)) return 'reserved control-plane or toolchain variable';
  for (const prefix of FORBIDDEN_CLIENT_PREFIXES) {
    if (upper.startsWith(prefix)) return `reserved prefix ${prefix}`;
  }
  if (!value || value.length < 4 || value.includes('\0') || value.includes('\n') || value.includes('\r')) {
    return 'value must be at least 4 characters without null or newline characters';
  }
  return null;
}

export function initializeDashboard() {
  const content = document.querySelector('#content'); const detail = document.querySelector('#detail'); const main = document.querySelector('#main');
  const sidebar = document.querySelector('#product-nav'); const alertBox = document.querySelector('#alert'); const announcer = document.querySelector('#announcer');
  // The sidebar is registry output; index.html ships an empty container so a page
  // label cannot live in two places.
  insertRendered(document.querySelector('#sidebar-nav'), renderSidebarNavMarkup());
  // A feature-gated entry is revealed only when its feature answers; an instance with traces turned off
  // never shows the Traces entry.
  void tracesAvailable().then((available) => {
    for (const link of sidebar.querySelectorAll('a[data-feature="agentTraces"]')) link.hidden = !available;
  });
  // The Inbox entry follows the same rule, and its badge shows the unread count only while one exists.
  void inboxStatus().then(({ available, unread }) => {
    for (const link of sidebar.querySelectorAll('a[data-feature="notifications"]')) link.hidden = !available;
    updateInboxBadge(available ? unread : 0);
  });

  // The dock is outside route-owned content; hiding/detaching never terminates a shell.
  // Each tab owns its own terminal pane, even when multiple tabs share one workspace.
  const dock = document.querySelector('#global-terminal-dock');
  const dockToggle = document.querySelector('#global-terminal-toggle');
  const dockSelect = document.querySelector('#global-terminal-workspace');
  const dockTabs = document.querySelector('#global-terminal-tabs');
  const dockPanels = document.querySelector('#global-terminal-panes');
  const dockDetach = document.querySelector('#global-terminal-detach');
  const dockSessions = new Map();
  let activeDockTab = '';
  let nextDockTab = 0;
  // Explicit signal prevents route navigation from aborting terminal polling and attach.
  const persistentApi = (path, options = {}) => api(path, {
    ...options, signal: options.signal ?? new globalThis.AbortController().signal
  });

  function renderDockTabs() {
    dockTabs.replaceChildren();
    for (const [tabId, entry] of dockSessions) {
      const button = document.createElement('button');
      button.id = 'global-terminal-tab-' + tabId;
      button.type = 'button';
      button.setAttribute('role', 'tab');
      button.setAttribute('aria-controls', entry.element.id);
      button.setAttribute('aria-selected', String(tabId === activeDockTab));
      button.textContent = entry.label;
      button.addEventListener('click', () => selectDockTab(tabId));
      dockTabs.append(button);
      entry.element.hidden = tabId !== activeDockTab;
    }
    dockDetach.disabled = !dockSessions.has(activeDockTab);
    if (dockSessions.size === 0) {
      dockPanels.replaceChildren();
      const note = document.createElement('p');
      note.textContent = 'Choose an active workspace to open or re-attach a terminal. A dock terminal never runs on the host.';
      dockPanels.append(note);
    }
  }

  function selectDockTab(tabId) {
    if (!dockSessions.has(tabId)) return;
    activeDockTab = tabId;
    renderDockTabs();
  }

  async function refreshDockWorkspaces() {
    const previous = dockSelect.value;
    try {
      const result = await persistentApi('/workspaces');
      const workspaces = (result.data?.workspaces ?? []).filter((w) => w.status === 'ACTIVE');
      dockSelect.replaceChildren(new globalThis.Option('Select active workspace', ''));
      for (const workspace of workspaces) {
        dockSelect.add(new globalThis.Option(repositoryName(workspace.repositoryUrl) + ' · ' + workspace.workspaceId.slice(0, 12), workspace.workspaceId));
      }
      if (workspaces.some((w) => w.workspaceId === previous)) dockSelect.value = previous;
      else if (workspaces.length) dockSelect.value = workspaces[0].workspaceId;
    } catch (error) { showError(error); }
  }

  async function addDockTab(workspaceId) {
    if (!/^ws_[A-Za-z0-9_-]{20,80}$/.test(workspaceId)) return;
    const tabId = String(++nextDockTab);
    const holder = document.createElement('div');
    holder.id = 'global-terminal-pane-' + tabId;
    holder.className = 'global-terminal-workspace';
    holder.setAttribute('role', 'tabpanel');
    holder.setAttribute('aria-labelledby', 'global-terminal-tab-' + tabId);
    if (dockSessions.size === 0) dockPanels.replaceChildren(holder);
    else dockPanels.append(holder);
    const label = dockSelect.selectedOptions[0]?.textContent ?? workspaceId.slice(0, 12);
    dockSessions.set(tabId, { element: holder, workspaceId, label, pane: undefined });
    selectDockTab(tabId);
    try {
      const result = await persistentApi('/workspaces/' + encodeURIComponent(workspaceId) + '/terminals');
      if (!dockSessions.has(tabId)) return; // detached during request
      const terminals = Array.isArray(result.data?.terminals) ? result.data.terminals : [];
      const idPrefix = 'dock-' + tabId + '-';
      insertRendered(holder, renderTerminalPanel({ workspaceId, terminals, idPrefix }));
      const pane = mountTerminalPane({
        root: holder.querySelector('#' + idPrefix + 'terminal-panel'),
        workspaceId, idPrefix, api: persistentApi, announce, onError: showError, terminals
      });
      if (!dockSessions.has(tabId)) { pane.dispose(); return; }
      dockSessions.get(tabId).pane = pane;
    } catch (error) {
      if (dockSessions.has(tabId)) {
        dockSessions.get(tabId).pane?.dispose();
        dockSessions.delete(tabId);
        holder.remove();
        if (activeDockTab === tabId) activeDockTab = dockSessions.keys().next().value ?? '';
        renderDockTabs();
      }
      showError(error);
    }
  }

  function hideDock() {
    dock.hidden = true;
    dockToggle.setAttribute('aria-expanded', 'false');
    dockToggle.focus();
  }
  function showDock() {
    dock.hidden = false;
    dockToggle.setAttribute('aria-expanded', 'true');
    void refreshDockWorkspaces();
  }
  dockToggle.addEventListener('click', () => { if (dock.hidden) showDock(); else hideDock(); });
  document.querySelector('#global-terminal-dismiss').addEventListener('click', hideDock);
  document.querySelector('#global-terminal-refresh').addEventListener('click', () => { void refreshDockWorkspaces(); });
  document.querySelector('#global-terminal-add').addEventListener('click', () => { void addDockTab(dockSelect.value); });
  dockDetach.addEventListener('click', () => {
    const entry = dockSessions.get(activeDockTab);
    if (!entry) return;
    entry.pane?.dispose();
    entry.element.remove();
    dockSessions.delete(activeDockTab);
    activeDockTab = dockSessions.keys().next().value ?? '';
    renderDockTabs();
  });
  const expandDock = document.querySelector('#global-terminal-fullscreen');
  expandDock.addEventListener('click', () => {
    const expanded = dock.classList.toggle('is-expanded');
    expandDock.setAttribute('aria-pressed', String(expanded));
    expandDock.textContent = expanded ? 'Restore' : 'Expand';
  });
  document.addEventListener('keydown', (event) => {
    if (event.ctrlKey && event.shiftKey && event.code === 'Backquote' &&
        !event.target?.closest?.('.terminal-surface')) {
      event.preventDefault();
      if (dock.hidden) showDock(); else hideDock();
    }
  });
  const dialog = document.querySelector('#confirm-dialog'); const menuButton = document.querySelector('#menu-button');
  const revealDialog = document.querySelector('#api-key-reveal-dialog');
  const confirm = createAsyncDialogController({ dialog, cancelButton: dialog.querySelector('[data-cancel]'), actionButton: document.querySelector('#confirm-action'), status: document.querySelector('#confirm-status'), reportError: showError });
  const apiKeyReveal = createApiKeyRevealController({
    dialog: revealDialog, secretField: document.querySelector('#api-key-secret'), copyButton: document.querySelector('#copy-api-key'),
    acknowledgeButton: document.querySelector('#acknowledge-api-key'), status: document.querySelector('#api-key-copy-status'),
    clipboard: globalThis.navigator.clipboard, reportError: showError
  });
  const bulkDialog = document.querySelector('#bulk-import-dialog');
  const bulkInput = document.querySelector('#bulk-import-input');
  const bulkPreview = document.querySelector('#bulk-import-preview');
  const bulkStatus = document.querySelector('#bulk-import-status');
  const bulkEnvIdField = document.querySelector('#bulk-import-env-id');
  let currentBulkEnvironment;
  let currentBulkProject;
  // Command palette state. Declared before `announce` so its invalidation hook is safe.
  const paletteLoader = createPaletteIndexLoader({
    requests: PALETTE_SOURCE_REQUESTS,
    fetchRows: (request) => api(request.path).then((result) => result?.data?.[request.rows])
  });
  let paletteActive = -1;
  let paletteInvoker;
  let paletteAnnounceTimer;
  function openBulkImport(environment, project) {
    currentBulkEnvironment = environment;
    currentBulkProject = project;
    if (bulkEnvIdField) bulkEnvIdField.value = environment.id;
    if (bulkInput) bulkInput.value = '';
    if (bulkPreview) insertRendered(bulkPreview, '');
    if (bulkStatus) bulkStatus.textContent = '';
    if (bulkDialog) bulkDialog.showModal();
    if (bulkInput) bulkInput.focus();
  }
  function closeBulkImport() {
    if (bulkInput) bulkInput.value = '';
    if (bulkPreview) insertRendered(bulkPreview, '');
    if (bulkStatus) bulkStatus.textContent = '';
    if (bulkDialog && bulkDialog.open) bulkDialog.close();
  }
  document.querySelector('#cancel-bulk-import')?.addEventListener('click', () => closeBulkImport());
  bulkDialog?.addEventListener('cancel', () => closeBulkImport());
  bulkDialog?.addEventListener('close', () => closeBulkImport());
  bulkInput?.addEventListener('input', () => {
    const parsed = parseDotEnv(bulkInput.value);
    if (!parsed.length) {
      insertRendered(bulkPreview, '<span class="diff-skip">No variable assignments found.</span>');
      return;
    }
    const existing = new Map((currentBulkEnvironment.secrets ?? []).map((s) => [s.name, s]));
    const seenInBatch = new Set();
    const lines = [];
    for (const item of parsed) {
      const err = validateSecretClient(item.name, item.value);
      const descHint = item.description ? ` (${escapeHtml(item.description)})` : '';
      if (err) {
        lines.push(`<span class="diff-err">&times; REJECTED: ${escapeHtml(item.name)} (${escapeHtml(err)})</span>`);
      } else if (seenInBatch.has(item.name)) {
        lines.push(`<span class="diff-err">&times; DUPLICATE: ${escapeHtml(item.name)} (duplicate in pasted batch)</span>`);
      } else {
        seenInBatch.add(item.name);
        const isExisting = existing.has(item.name);
        if (isExisting) {
          const prev = existing.get(item.name);
          lines.push(`<span class="diff-rot">&#8635; ROTATE: ${escapeHtml(item.name)}${descHint} (v${escapeHtml(prev.version ?? prev.generation)} &rarr; v${escapeHtml((prev.version ?? prev.generation) + 1)})</span>`);
        } else {
          lines.push(`<span class="diff-add">+ CREATE: ${escapeHtml(item.name)}${descHint}</span>`);
        }
      }
    }
    insertRendered(bulkPreview, lines.join(''));
  });
  document.querySelector('#bulk-import-form')?.addEventListener('submit', (event) => {
    event.preventDefault();
    if (!currentBulkEnvironment || !bulkInput || !bulkInput.value.trim()) return;
    const parsed = parseDotEnv(bulkInput.value);
    if (!parsed.length) return;
    const existing = new Map((currentBulkEnvironment.secrets ?? []).map((s) => [s.name, s]));
    const seen = new Set();
    const validItems = [];
    const errors = [];
    for (const item of parsed) {
      const err = validateSecretClient(item.name, item.value);
      if (err) {
        errors.push(`${item.name}: ${err}`);
        continue;
      }
      if (seen.has(item.name)) {
        errors.push(`${item.name}: duplicate key in batch`);
        continue;
      }
      seen.add(item.name);
      const prev = existing.get(item.name);
      validItems.push({
        name: item.name,
        value: item.value,
        ...(item.description ? { description: item.description } : {}),
        action: prev ? 'rotate' : 'create',
        expectedGeneration: prev ? Number(prev.generation) : 0
      });
    }
    if (errors.length > 0) {
      if (bulkStatus) bulkStatus.textContent = `Fix ${errors.length} rejected item(s) before applying.`;
      return;
    }
    if (!validItems.length) return;
    const form = event.currentTarget;
    const envId = currentBulkEnvironment.id;
    const projId = currentBulkProject?.id;
    const isGlobal = envId === 'global';
    const endpoint = isGlobal ? '/secrets/bulk' : `/environments/${encodeURIComponent(envId)}/secrets/bulk`;
    void submitForm(form, 'Applying…', async () => {
      await api(endpoint, {
        method: 'POST',
        body: requestBody({ items: validItems })
      });
    }, async () => {
      closeBulkImport();
      announce('Bulk secrets applied successfully.');
      if (isGlobal) {
        await loadGlobalSecrets();
      } else if (projId) {
        await loadProject(projId);
      }
    });
  });
  const setBusy = (busy) => content.setAttribute('aria-busy', String(busy));
  const announce = (message) => { announcer.textContent = message; toast(message); invalidatePalette(); };
  function toast(message, kind = '') {
    const region = document.querySelector('#toasts');
    if (!region) return;
    const node = document.createElement('div');
    node.className = kind ? `toast ${kind}` : 'toast';
    node.textContent = message;
    region.appendChild(node);
    globalThis.setTimeout(() => node.remove(), 4200);
  }
  let apiKeyPageData;
  const errorText = (error) => (error.status === 401 ? 'Your dashboard session ended. Sign in again.'
    : error.status === 403 && error.code === GITHUB_USER_AUTHORIZATION_REQUIRED_CODE ? GITHUB_USER_AUTHORIZATION_REQUIRED_MESSAGE
    : error.status === 409 ? 'This item changed after you opened it. Review the latest version before trying again.' : error.message);
  function showError(error) {
    document.querySelector('.page-header').removeAttribute('data-shell-pending');
    alertBox.hidden = false;
    alertBox.textContent = errorText(error);
    setBusy(false);
  }
  const requestBody = (value) => JSON.stringify(value);
  function setTitle(title, help) {
    document.querySelector('#page-title').textContent = title; document.querySelector('#page-help').textContent = help;
    document.querySelector('.page-header').removeAttribute('data-shell-pending');
    document.title = `${title} | Cloud Harness`;
  }
  function selectNavigation(section) {
    // A loader passes a page id and nothing else: the registry owns which sidebar
    // entry stays current, the heading, the help text and the document title.
    const page = pageById(section);
    const activeId = page ? navigationPageId(page) : section;
    for (const link of sidebar.querySelectorAll('a[data-section]')) {
      if (link.dataset.section === activeId) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    }
    insertRendered(document.querySelector('#context-nav'), '');
    // The action slot follows the page, so a page without a primary action cannot
    // inherit the previous page's button.
    insertRendered(document.querySelector('#page-actions'), '');
    if (page) {
      setTitle(page.title, page.help);
      // The eyebrow names the sidebar group the page lives in, so the heading also says where you are.
      const group = DASHBOARD_GROUPS.find((entry) => entry.id === page.group && entry.id !== 'home');
      document.querySelector('#page-eyebrow').textContent = group ? group.label : page.group === 'account' ? 'Account' : 'Console';
    }
  }
  /**
   * The page's single primary action (plus at most one secondary action) lives in
   * the shell's action slot, next to the page heading, instead of inside content.
   */
  function setPageActions(markup) {
    insertRendered(document.querySelector('#page-actions'), markup ?? '');
  }
  /**
   * Dialog wiring. Opening is delegated once on the document, because a page's
   * primary action lives in the shell's action slot — outside `#content` — so a
   * content-scoped binding would silently miss the most important trigger.
   * Dismissal is bound per render, since the `close` event does not bubble.
   */
  function openDialog(trigger) {
    const target = document.getElementById(trigger.dataset.dialog);
    if (!target || typeof target.showModal !== 'function') return;
    target.dataset.invokerId = trigger.id ?? '';
    if (!target.open) target.showModal();
    const firstField = target.querySelector('input:not([type="hidden"]), select, textarea');
    (firstField ?? target.querySelector('[data-dialog-close]'))?.focus?.();
  }
  document.addEventListener('click', (event) => {
    const closeTrigger = event.target?.closest?.('[data-dialog-close]');
    if (closeTrigger) { closeTrigger.closest('dialog')?.close(); return; }
    const trigger = event.target?.closest?.('[data-dialog]');
    if (trigger) openDialog(trigger);
  });
  function bindDialogDismissal(root) {
    for (const dialogElement of root.querySelectorAll('dialog')) {
      dialogElement.querySelector('[data-dialog-close]')?.addEventListener('click', () => dialogElement.close());
      dialogElement.addEventListener('close', () => {
        const invokerId = dialogElement.dataset.invokerId;
        if (invokerId) document.getElementById(invokerId)?.focus?.({ preventScroll: true });
      });
    }
  }
  /** Copy affordances for identifiers: the value is copied, never re-rendered. */
  function bindCopyAffordances(root) {
    for (const chip of root.querySelectorAll('[data-copy]')) {
      chip.addEventListener('click', async () => {
        const value = chip.dataset.copy ?? '';
        const label = chip.dataset.copyLabel ?? 'Value';
        try {
          await globalThis.navigator.clipboard.writeText(value);
          chip.textContent = 'Copied';
          announce(`${label} copied.`);
          globalThis.setTimeout(() => { chip.textContent = value; }, 2_000);
        } catch {
          announce('Copy failed. Select the value and copy it manually.');
        }
      });
    }
  }
  /** The Traces page, one trace's detail, and the agent Traces panel share the Dashboard's one polling controller. */
  const traceViews = createTracesView({ insert: insertRendered, navigate: navigateTo, createPoller: createImportPollingController, announce });
  const inboxView = createInboxView({ insert: insertRendered, announce, onUnread: updateInboxBadge });
  // Static pages resolve through the registry; detail routes keep their own matchers
  // because they need the captured id.
  const PAGE_LOADERS = {
    overview: loadOverview,
    inbox: loadInbox,
    workspaces: loadIndex,
    audit: loadAudit,
    projects: loadProjects,
    secrets: loadGlobalSecrets,
    models: loadModels,
    skills: loadSkills,
    integrations: loadGitHub,
    'mcp-servers': loadMcpServers,
    automations: () => loadAutomations(),
    traces: loadTraces,
    knowledge: loadKnowledge,
    agents: loadAgents,
    activity: loadActivity,
    approvals: loadApprovals,
    packages: loadPackages,
    terminals: loadTerminals,
    artifacts: loadArtifacts,
    'api-keys': loadApiKeys,
    settings: loadSettings,
    'agent-policies': () => loadAgentPolicies(),
    changelog: loadChangelog,
    profile: loadProfile
  };
  let loadQueue = Promise.resolve();
  let loadController;
  function load() {
    loadController?.abort();
    disposeTerminalPane();
    traceViews.dispose();
    const controller = new globalThis.AbortController();
    loadController = controller;
    const queued = loadQueue.catch(() => undefined).then(async () => {
      if (controller.signal.aborted) return;
      setNavigationSignal(controller.signal);
      await performLoad(controller.signal);
    });
    loadQueue = queued;
    return queued;
  }
  // The Connect Gemini panel's one-time credentials live only in its two inputs. Every
  // navigation, Settings re-render, dismiss, and pagehide wipes them and bumps the
  // generation, so a registration answer that arrives afterwards is never shown.
  let geminiGeneration = 0;
  let wipeGeminiInputs = () => {};
  const clearGeminiCredentials = () => { geminiGeneration += 1; wipeGeminiInputs(); };
  globalThis.addEventListener('pagehide', clearGeminiCredentials);
  async function performLoad(signal) {
    clearGeminiCredentials();
    alertBox.hidden = true; setBusy(true);
    try {
      const pathname = location.pathname;
      const pathMatch = pathname.match(/^\/dashboard\/workspaces\/(ws_[A-Za-z0-9_-]{20,80})(?:\/(summary|agents|runtime|terminal|files|git|automation|deploy|artifacts|activity))?$/);
      const projectPolicyMatch = pathname.match(/^\/dashboard\/projects\/(prj_[A-Za-z0-9_-]{20,80})\/agent-policies$/);
      const projectMatch = pathname.match(/^\/dashboard\/projects\/(prj_[A-Za-z0-9_-]{20,80})$/);
      const knowledgeMatch = pathname.match(/^\/dashboard\/knowledge\/(kn_[A-Za-z0-9_-]{10,80})$/);
      const mcpServerMatch = pathname.match(/^\/dashboard\/mcp-servers\/(mcps_[A-Za-z0-9_-]{20,80})$/);
      const agentMatch = pathname.match(/^\/dashboard\/agents\/(agent_[A-Za-z0-9_-]{20,80})$/);
      const automationRunMatch = pathname.match(/^\/dashboard\/automations\/runs\/(wfl_[a-f0-9]{32})$/);
      const traceMatch = pathname.match(/^\/dashboard\/traces\/(trc_[a-z2-7]{26})$/);
      const page = pageForPath(pathname);
      if (pathMatch?.[2] === 'files') await loadFiles(pathMatch[1]);
      else if (pathMatch?.[2] === 'runtime') await loadRuntime(pathMatch[1]);
      else if (pathMatch) await loadWorkspace(pathMatch[1], pathMatch[2] ?? 'summary');
      else if (projectPolicyMatch) await loadAgentPolicies(projectPolicyMatch[1]);
      else if (projectMatch) await loadProject(projectMatch[1]);
      else if (knowledgeMatch) await loadKnowledgeDetailView(knowledgeMatch[1]);
      else if (mcpServerMatch) await loadMcpServerDetail(mcpServerMatch[1]);
      else if (agentMatch) await loadAgentDetail(agentMatch[1]);
      else if (automationRunMatch) await loadAutomations(automationRunMatch[1]);
      else if (traceMatch) await loadTraceDetail(traceMatch[1]);
      else if (page && PAGE_LOADERS[page.id]) await PAGE_LOADERS[page.id]();
      else throw Object.assign(new Error('Dashboard page not found.'), { status: 404 });
      if (signal.aborted) return;
      // Shared resource-page behavior is wired once per render rather than in every
      // loader: dialog dismissal with focus restore, and copy affordances in both
      // the content and the shell's action slot.
      bindDialogDismissal(content);
      bindCopyAffordances(content); bindCopyAffordances(document.querySelector('#page-actions'));
      // Focus moves for screen readers; the ring is suppressed because a mouse
      // navigation should not frame the whole column. The skip link still shows it.
      setBusy(false); main.focus({ preventScroll: true, focusVisible: false });
    } catch (error) {
      if (signal.aborted || error?.name === 'AbortError') return;
      showError(error);
      // A failed page load must not leave the "Loading…" placeholder (or the previous
      // page) standing under the alert: the content says it failed and offers a retry.
      insertRendered(content, '<div class="empty"><h3>This page could not load.</h3><p>The reason is shown above.</p><button id="retry-load" type="button">Try again</button></div>');
      content.querySelector('#retry-load')?.addEventListener('click', () => { void load(); });
    }
  }
  async function loadSkills() {
    selectNavigation('skills');
    document.querySelector('#command-surface').hidden = true;
    // Creating a skill is this page's one primary action, and it lives in the shell's action slot so it is
    // reachable from every tab. `selectNavigation` has already emptied that slot, so nothing is inherited.
    setPageActions(`${renderSecondaryAction({ id: 'open-skill-upload', label: 'Upload skills', dialogId: 'skill-upload-dialog' })}${renderPrimaryAction({ id: 'open-skill-editor', label: 'New skill', dialogId: 'skill-editor-dialog' })}`);
    insertRendered(content, renderSkillsSkeleton());

    let rows = [];
    let query = '';
    // Filters and sort are applied in the browser over the rows the server already returned, because the
    // library is small enough that a round trip per keystroke would cost more than it explains.
    let providerFilter = '';
    let stateFilter = '';
    let tagFilter = '';
    let sortKey = 'name';

    const library = createSkillsLibraryController({
      bulkBar: document.querySelector('#skills-bulk-bar'),
      bulkCount: document.querySelector('#skills-bulk-count'),
      onSearch: (value) => { query = value; paintLibrary(); },
      onBulk: async (action, skillIds) => {
        const merged = [];
        for (const group of groupBulkRequests(rows, skillIds)) {
          const result = await api('/skills/bulk', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action, skillIds: group.skillIds, expectedGeneration: group.generation ?? 0 })
          });
          merged.push(...(result.data.results ?? []));
        }
        return merged;
      }
    });

    function paintLibrary() {
      const body = document.querySelector('#skills-library-table tbody');
      if (!body) return;
      const needle = query.trim().toLowerCase();
      const tag = tagFilter.trim().toLowerCase();
      const sortField = sortKey === 'name' ? 'displayName' : sortKey;
      const visible = rows
        .filter((skill) => providerFilter === '' || skill.provider === providerFilter)
        .filter((skill) => stateFilter === '' || skill.state === stateFilter)
        .filter((skill) => tag === '' || (Array.isArray(skill.tags) ? skill.tags : [])
          .some((entry) => String(entry).toLowerCase().includes(tag)))
        .filter((skill) => needle === '' || `${skill.displayName} ${skill.slug} ${skill.provider}`.toLowerCase().includes(needle))
        .sort((a, b) => String(a[sortField] ?? '').localeCompare(String(b[sortField] ?? '')));
      const state = skillsLibraryState({ total: rows.length, visible: visible.length });
      insertRendered(body, renderSkillsLibraryRows(visible));
      const cards = document.querySelector('#skills-library-cards');
      if (cards) insertRendered(cards, renderSkillsLibraryCards(visible));
      paintLibraryState(state);
      // Both renderings carry the same controls, so both are wired rather than only the visible one.
      for (const scope of [body, cards]) {
        if (!scope) continue;
        for (const box of scope.querySelectorAll('[data-skill-select]')) {
          box.addEventListener('change', () => library.toggle(box.getAttribute('data-skill-select'), box.checked));
        }
        for (const button of scope.querySelectorAll('[data-skill-detail]')) {
          button.addEventListener('click', () => { void openSkillDetail(button.getAttribute('data-skill-detail')).catch(showError); });
        }
      }
    }

    /**
     * The library's states are exclusive: the table and its mobile card list carry the rows, and the
     * empty block carries one of the two reasons there are none. The count is stated in every case.
     */
    function paintLibraryState(state) {
      const showingRows = state.kind === 'rows';
      const table = document.querySelector('#skills-library-table');
      const cards = document.querySelector('#skills-library-cards');
      const empty = document.querySelector('#skills-library-empty');
      const message = document.querySelector('#skills-library-empty-message');
      const action = document.querySelector('#skills-library-empty-action');
      const count = document.querySelector('#skills-library-count');
      if (table) table.hidden = !showingRows;
      if (cards) cards.hidden = !showingRows;
      if (empty) empty.hidden = showingRows;
      if (message) message.textContent = state.message;
      if (count) count.textContent = state.count;
      if (action) {
        action.textContent = state.actionLabel;
        action.setAttribute('data-skills-action', state.action ?? '');
      }
    }

    /**
     * Usage and preset rows are built from text nodes rather than from markup, because both lists carry
     * values the server chose and a list is not worth an injection surface. Usage names the two places a
     * skill can be in use rather than a count, since a skill inside a set and a skill pinned by a live
     * workspace are different risks, and lock is that fact stated as its consequence.
     */
    function skillUsageNodes(usage) {
      const sets = Array.isArray(usage?.sets) ? usage.sets : [];
      const live = Array.isArray(usage?.liveWorkspaces) ? usage.liveWorkspaces : [];
      const locked = sets.length > 0 || live.length > 0;
      const nodes = [];
      const lock = document.createElement('p');
      lock.id = 'skill-usage-lock';
      lock.textContent = locked ? 'locked' : 'unlocked';
      nodes.push(lock);
      const setsHeading = document.createElement('h4');
      setsHeading.textContent = 'Skill sets';
      nodes.push(setsHeading, ...(sets.length === 0
        ? [textNode('li', 'Not in any skill set.')]
        : sets.map((set) => textNode('li', `${set.name} ${set.skillSetId}`))));
      const liveHeading = document.createElement('h4');
      liveHeading.textContent = 'Live workspaces';
      nodes.push(liveHeading, ...(live.length === 0
        ? [textNode('li', 'Not pinned by any live workspace.')]
        : live.map((entry) => textNode('li', `${entry.name} ${entry.status} ${entry.revisionId}`))));
      return nodes;
    }

    /** A preset is a suggestion to install, so its row says installable rather than reading as inventory. */
    function skillPresetNodes(presets) {
      const rows = Array.isArray(presets) ? presets : [];
      if (rows.length === 0) return [textNode('li', 'No presets are available to install.')];
      return rows.map((preset) => {
        const item = textNode('li', `${preset.name} ${preset.defaultRevision} ${preset.description} ${preset.installable ? 'installable' : 'unavailable'}`);
        item.setAttribute('data-preset-id', String(preset.id ?? ''));
        return item;
      });
    }

    function textNode(tag, value) {
      const element = document.createElement(tag);
      element.textContent = String(value ?? '');
      return element;
    }

    /**
     * Search results name what could be imported, so each row carries the provider and the reference an
     * import would take. A provider that failed is reported beside the hits rather than replacing them,
     * because an empty list and a broken provider are different facts.
     */
    function skillSearchNodes(data) {
      const local = Array.isArray(data?.local) ? data.local : [];
      const remote = Array.isArray(data?.results) ? data.results : [];
      const providers = Array.isArray(data?.providers) ? data.providers : [];
      const nodes = [];
      for (const provider of providers) {
        if (provider.status !== 'ok') nodes.push(textNode('p', `${provider.provider}: ${provider.warning ?? 'unavailable'}`));
      }
      if (local.length === 0 && remote.length === 0) {
        nodes.push(textNode('p', 'No skills matched.'));
        return nodes;
      }
      const list = document.createElement('ul');
      for (const skill of local) list.append(textNode('li', `${skill.displayName} ${skill.slug} local`));
      for (const hit of remote) list.append(textNode('li', `${hit.name} ${hit.reference} ${hit.provider}`));
      nodes.push(list);
      return nodes;
    }

    /** Loads a tab's data the first time it is entered, which is what the tab controller guarantees. */
    /** The drawer reads revisions from the server, and a restore republishes rather than rewrites. */
    async function openSkillDetail(skillId) {
      const skill = rows.find((candidate) => candidate.id === skillId);
      const drawer = document.querySelector('#skill-detail');
      if (!drawer) return;
      drawer.hidden = false;
      // The drawer names what is open. Without it the operator has to remember which row they clicked
      // once the table has scrolled away, and four unlabelled containers have to speak for themselves.
      const title = document.querySelector('#skill-detail-title');
      const slugLine = document.querySelector('#skill-detail-slug');
      if (title) title.textContent = skill ? skill.displayName : 'Skill detail';
      if (slugLine) slugLine.textContent = skill ? skill.slug : '';
      // Instructions come from the row the server already returned, so the section carries real content
      // instead of being a labelled box the page never fills.
      const instructionsBox = document.querySelector('#skill-detail-instructions');
      if (instructionsBox) {
        const instructions = skill && typeof skill.instructions === 'string' ? skill.instructions.trim() : '';
        instructionsBox.replaceChildren(textNode('pre', instructions === '' ? 'No instructions recorded for the current revision.' : instructions));
      }

      const revisions = (await api(`/skills/${encodeURIComponent(skillId)}/revisions`)).data.revisions ?? [];
      const box = document.querySelector('#skill-detail-revisions');
      if (!box) return;
      insertRendered(box, renderSkillRevisions(revisions, skill ? skill.currentRevisionId : undefined));
      for (const button of box.querySelectorAll('[data-skill-restore]')) {
        button.addEventListener('click', () => { void restoreRevision(skillId, button.getAttribute('data-skill-restore')).catch(showError); });
      }
      for (const button of box.querySelectorAll('[data-skill-diff]')) {
        button.addEventListener('click', () => { void showRevisionDiff(skillId, button.getAttribute('data-skill-diff')).catch(showError); });
      }
      for (const button of box.querySelectorAll('[data-skill-fork]')) {
        button.addEventListener('click', () => { void forkRevision(skillId, button.getAttribute('data-skill-fork')).catch(showError); });
      }
      // The drawer is what tells the editor which skill it is editing, so opening a skill is also what
      // switches the form from creating a source to adding a revision.
      editingSkillId = skillId;

      // Usage and lock come from their own reader, because what would break if this skill changed is a
      // different question from what its revisions contain, and the drawer previously left the usage
      // container in the skeleton empty while showing a lock column only for registry entries.
      const usageBox = document.querySelector('#skill-detail-usage');
      if (usageBox) {
        const usage = (await api(`/skills/${encodeURIComponent(skillId)}/usage`)).data;
        usageBox.replaceChildren(...skillUsageNodes(usage));
      }
    }

    /**
     * A fork starts a new source from the bytes a revision pinned, so it asks for the new source's slug and
     * display name rather than rewriting the revision it came from.
     */
    async function forkRevision(skillId, revisionId) {
      const skill = rows.find((candidate) => candidate.id === skillId);
      const slug = `${skill ? skill.slug : 'skill'}-fork`;
      await api(`/skills/${encodeURIComponent(skillId)}/revisions/${encodeURIComponent(revisionId)}/fork`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ slug, displayName: `${skill ? skill.displayName : 'Skill'} fork`, expectedGeneration: 0 })
      });
      rows = (await api('/skills')).data.skills ?? [];
      paintLibrary();
    }

    /** The diff reader reports a revision whose bytes are missing rather than an empty diff, so the two
     * outcomes are shown as what they are instead of both reading as "no changes". */
    async function showRevisionDiff(skillId, revisionId) {
      const box = document.querySelector('#skill-revision-diff');
      if (!box) return;
      const skill = rows.find((candidate) => candidate.id === skillId);
      const from = skill ? skill.currentRevisionId : undefined;
      if (!from) {
        box.textContent = 'No current revision to compare against.';
        return;
      }
      const response = await api(`/skills/${encodeURIComponent(skillId)}/diff?from=${encodeURIComponent(from)}&to=${encodeURIComponent(revisionId)}`);
      const data = response.data ?? {};
      box.textContent = typeof data.diff === 'string' && data.diff !== ''
        ? data.diff
        : (typeof data.warning === 'string' ? data.warning : 'No differences.');
    }

    async function restoreRevision(skillId, revisionId) {
      const skill = rows.find((candidate) => candidate.id === skillId);
      await api(`/skills/${encodeURIComponent(skillId)}/restore`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ revisionId, expectedGeneration: skill ? skill.generation : 0 })
      });
      rows = (await api('/skills')).data.skills ?? [];
      paintLibrary();
      await openSkillDetail(skillId);
    }

    async function enterSkillsTab(name) {
      try {
        if (name === 'library') {
          rows = (await api('/skills')).data.skills ?? [];
          paintLibrary();
        } else if (name === 'discover') {
          // The Discover tab is search-driven, so entering it states what it waits for instead of leaving the
          // panel at whatever the skeleton shipped with, which is what made it look like dead UI.
          const results = document.querySelector('#skills-search-results');
          if (results && results.childElementCount === 0) {
            results.replaceChildren(textNode('p', 'Search a registry to find a skill to import.'));
          }
        } else if (name === 'sets') {
          if (rows.length === 0) rows = (await api('/skills')).data.skills ?? [];
          const picker = document.querySelector('#skill-set-picker');
          if (picker) insertRendered(picker, renderSkillSetPicker(rows));
        } else if (name === 'registry') {
          const body = document.querySelector('#skills-registry-table tbody');
          const registry = await api('/toolkit-registry');
          if (body) insertRendered(body, renderSkillsRegistryRows(registry.data.entries));
          // Presets are rendered from their own field, so a suggestion to install never appears in the
          // table of what is already cached and locked.
          const suggestions = document.querySelector('#skills-registry-suggestions');
          if (suggestions) suggestions.replaceChildren(...skillPresetNodes(registry.data.presets));
        }
      } catch (error) {
        showError(error);
      }
    }

    /** Server state is authoritative after a bulk change, so the table is reloaded rather than patched. */
    async function runBulk(action) {
      await library.runBulk(action);
      rows = (await api('/skills')).data.skills ?? [];
      paintLibrary();
    }

    document.querySelector('#skills-bulk-archive')?.addEventListener('click', () => { void runBulk('archive').catch(showError); });
    document.querySelector('#skills-bulk-disable')?.addEventListener('click', () => { void runBulk('disable').catch(showError); });
    document.querySelector('#skills-library-search')?.addEventListener('input', (event) => library.search(event.target.value));
    document.querySelector('#skills-library-provider')?.addEventListener('change', (event) => { providerFilter = String(event.target.value); paintLibrary(); });
    document.querySelector('#skills-library-state')?.addEventListener('change', (event) => { stateFilter = String(event.target.value); paintLibrary(); });
    document.querySelector('#skills-library-tag')?.addEventListener('input', (event) => { tagFilter = String(event.target.value); paintLibrary(); });
    document.querySelector('#skills-library-sort')?.addEventListener('change', (event) => { sortKey = String(event.target.value); paintLibrary(); });

    document.querySelector('#skills-search-run')?.addEventListener('click', () => {
      const input = document.querySelector('#skills-search-input');
      const results = document.querySelector('#skills-search-results');
      const query = input ? String(input.value).trim() : '';
      if (query === '') {
        if (results) results.replaceChildren(textNode('p', 'Enter a search term.'));
        return;
      }
      // Every provider the schema allows is asked, so a fan-out that reached only the local registry would
      // be a visible result rather than a silent one.
      void api(`/skills/search?query=${encodeURIComponent(query)}&providers=local,skills-sh,skillx`)
        .then((response) => { if (results) results.replaceChildren(...skillSearchNodes(response.data)); })
        .catch(showError);
    });

    /**
     * Starts an import from whatever the wizard currently holds, so that the submit and the retry are one
     * path rather than two controls that can drift. The job line reports the guidance for the state rather
     * than the bare state token, because a line reading only "failed" leaves an operator with nothing to
     * act on, and the cache-miss case has an exact remedy this page already knows how to state.
     */
    function startSkillImport() {
      const source = document.querySelector('#skill-import-source');
      const refField = document.querySelector('#skill-import-ref');
      const kindField = document.querySelector('#skill-import-scope');
      const review = document.querySelector('#skill-import-review');
      const jobBox = document.querySelector('#skill-import-job');
      const built = buildSkillImportRequest({
        sourceKind: kindField ? kindField.value : 'skills-sh',
        sourceRef: source ? source.value : '',
        ref: refField ? refField.value : ''
      });
      if (!built.ok) {
        if (review) review.textContent = built.message;
        return;
      }
      if (review) review.textContent = 'Import queued.';
      // The job line belongs to the new job from here on, so a Cancel before its first poll cannot reach
      // the previous job.
      if (jobBox) { jobBox.removeAttribute('data-job-id'); jobBox.removeAttribute('data-job-generation'); }
      void api('/skill-imports', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(built.body)
      })
        .then((started) => {
          const jobId = started && started.data ? started.data.id : undefined;
          if (!jobId || !jobBox) return undefined;
          const poller = createImportPollingController({
            fetchJob: async () => (await api(`/skill-imports/${encodeURIComponent(jobId)}`)).data,
            onState: (job) => {
              jobBox.textContent = renderImportJobGuidance(job);
              // The cancel control reads the id from the line the operator is already watching, so the two
              // cannot drift apart.
              jobBox.setAttribute('data-job-id', String(job.id ?? jobId));
              // The cancel is fenced on the generation the operator is looking at, so it cannot land on a
              // job that moved on since this line was drawn.
              if (typeof job.generation === 'number') jobBox.setAttribute('data-job-generation', String(job.generation));
              else jobBox.removeAttribute('data-job-generation');
            },
            isTerminal: isTerminalImportState
          });
          return poller.start();
        })
        .catch(showError);
    }

    // The retry is the same path as the submit, which is what the wizard's own guidance promises when it
    // tells an operator to import and retry after a cache miss.
    document.querySelector('#skill-import-submit')?.addEventListener('click', () => { startSkillImport(); });
    document.querySelector('#skill-import-retry')?.addEventListener('click', () => { startSkillImport(); });

    document.querySelector('#skill-import-cancel')?.addEventListener('click', () => {
      const jobBox = document.querySelector('#skill-import-job');
      const jobId = jobBox ? jobBox.getAttribute('data-job-id') : null;
      const generation = Number(jobBox ? jobBox.getAttribute('data-job-generation') : NaN);
      if (!jobId || !Number.isInteger(generation) || generation < 1) return;
      void api(`/skill-imports/${encodeURIComponent(jobId)}/cancel`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ expectedGeneration: generation })
      }).catch(showError);
    });

    document.querySelector('#skill-set-save')?.addEventListener('click', () => {
      const nameField = document.querySelector('#skill-set-name');
      const status = document.querySelector('#skill-set-status');
      const selectedIds = [...document.querySelectorAll('#skill-set-picker [data-set-member]:checked')]
        .map((box) => box.getAttribute('data-set-member'));
      const built = buildSkillSetBody({ name: nameField ? nameField.value : '', skills: rows, selectedIds });
      if (!built.ok) {
        if (status) status.textContent = built.message;
        return;
      }
      void api('/skill-sets', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(built.body)
      })
        .then(() => { if (status) status.textContent = 'Skill set created.'; })
        .catch((error) => { if (status) status.textContent = error instanceof Error ? error.message : 'The set could not be created.'; });
    });

    // Editing an existing skill and creating a new one share one form, so the form has to know which of the
    // two it is doing: a create posts a new source, an edit adds a revision to the skill open in the drawer.
    let editingSkillId = null;
    const editor = createSkillEditorController({
      slug: document.querySelector('#skill-editor-slug'),
      displayName: document.querySelector('#skill-editor-name'),
      instructions: document.querySelector('#skill-editor-instructions'),
      save: async (body) => {
        if (editingSkillId) {
          return (await api(`/skills/${encodeURIComponent(editingSkillId)}/revisions`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ instructions: body.instructions, expectedGeneration: body.expectedGeneration })
          })).data;
        }
        return (await api('/skills', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body)
        })).data;
      }
    });

    /**
     * One dialog serves both modes, so creating and editing cannot drift in their validation or their
     * mode switch. The slug and display name are fixed while editing because a revision carries the
     * instructions only, and an editable field there would look like a change the save path drops.
     */
    function openSkillEditor(skill) {
      const dialog = document.querySelector('#skill-editor-dialog');
      const title = document.querySelector('#skill-editor-title');
      const description = document.querySelector('#skill-editor-description');
      const slugField = document.querySelector('#skill-editor-slug');
      const nameField = document.querySelector('#skill-editor-name');
      const instructions = document.querySelector('#skill-editor-instructions');
      const status = document.querySelector('#skill-editor-status');
      editingSkillId = skill ? skill.id : null;
      if (title) title.textContent = skill ? `Add a revision to ${skill.slug}` : 'Create a custom skill';
      if (description) {
        description.textContent = skill
          ? 'Saving adds a revision of the instructions. The slug and display name stay as they are.'
          : 'Instructions are stored as the skill\u2019s SKILL.md.';
      }
      if (slugField) { slugField.value = skill ? skill.slug : ''; slugField.disabled = Boolean(skill); }
      if (nameField) { nameField.value = skill ? skill.displayName : ''; nameField.disabled = Boolean(skill); }
      if (instructions) instructions.value = skill && typeof skill.instructions === 'string' ? skill.instructions : '';
      if (status) status.textContent = '';
      if (!dialog || dialog.open) return;
      // The invoker is remembered so closing the dialog puts focus back on what opened it.
      dialog.dataset.invokerId = skill ? 'skill-detail-edit' : 'open-skill-editor';
      dialog.showModal();
      // Editing has one editable field, so focus belongs there rather than on the fixed slug.
      (skill ? instructions : slugField)?.focus?.();
    }

    document.querySelector('#skill-detail-edit')?.addEventListener('click', () => {
      openSkillEditor(rows.find((candidate) => candidate.id === editingSkillId));
    });

    // The drawer had no way out: `openSkillDetail` set `hidden = false` and nothing ever set it back, so
    // the panel stayed open over the library for the rest of the session.
    document.querySelector('#skill-detail-close')?.addEventListener('click', () => {
      const drawer = document.querySelector('#skill-detail');
      if (drawer) drawer.hidden = true;
      editingSkillId = null;
      const title = document.querySelector('#skill-editor-title');
      if (title) title.textContent = 'Create a custom skill';
    });
    document.querySelector('#skill-editor')?.addEventListener('submit', (event) => {
      event.preventDefault();
      const status = document.querySelector('#skill-editor-status');
      const wasEditing = editingSkillId !== null;
      void editor.submit().then(async (result) => {
        // A failure keeps the dialog open with the draft intact, which is why the status line stays for it.
        if (!result.ok) { if (status) status.textContent = result.message; return; }
        // A success closes the dialog, so the outcome is announced where the operator still is rather than
        // on a status line that is about to disappear.
        if (status) status.textContent = '';
        document.querySelector('#skill-editor-dialog')?.close();
        // Version drift is advisory: the runner reports it alongside a successful save rather than
        // refusing one, so it is announced with the outcome instead of shown as a failure.
        const drift = typeof result.data?.warning === 'string' ? result.data.warning : null;
        const outcome = wasEditing ? 'Revision added.' : 'Skill created.';
        announce(drift ? `${outcome} ${drift}` : outcome);
        // The new skill is only visible once the server agrees it exists, so the library reloads from
        // the server rather than assuming the row it just sent.
        await enterSkillsTab('library');
      }).catch(showError);
    });

    // An archive is uploaded as bytes, so this is the one control that does not go through the JSON
    // helper. The per-item results are rendered rather than announced, because a partial upload has to
    // say which entries conflicted while the dialog is still open.
    const uploadForm = document.querySelector('#skill-upload');
    const uploader = createSkillUploadController({
      file: () => document.querySelector('#skill-upload-file')?.files?.[0],
      maxBytes: SKILL_ARCHIVE_MAX_BYTES,
      post: (buffer) => api('/skill-archives', { method: 'POST', headers: { 'content-type': 'application/zip' }, body: buffer }),
      setBusy: (busy) => {
        const button = uploadForm?.querySelector('#skill-upload-save');
        if (button) button.disabled = busy;
        if (busy) uploadForm?.setAttribute('aria-busy', 'true'); else uploadForm?.removeAttribute('aria-busy');
      },
      setStatus: (text) => { const status = document.querySelector('#skill-upload-status'); if (status) status.textContent = text; },
      // Built as nodes rather than markup: a slug, an error code and its message all originate in the upload.
      setRows: (rows) => {
        const results = document.querySelector('#skill-upload-results');
        if (!results) return;
        results.replaceChildren();
        for (const row of rows) {
          const item = document.createElement('li');
          const slug = document.createElement('span');
          slug.className = 'mono';
          slug.textContent = row.slug;
          item.append(slug, ` ${row.text}`);
          results.append(item);
        }
      },
      reload: () => enterSkillsTab('library')
    });
    uploadForm?.addEventListener('submit', (event) => {
      event.preventDefault();
      void uploader.submit().then((result) => { if (result.reason === 'error') showError(result.error); });
    });

    const names = ['library', 'discover', 'sets', 'registry'];
    const panels = names.map((name) => ({ name, element: document.querySelector(`#skills-panel-${name}`) }));
    const tabs = names.map((name) => ({ name, element: document.querySelector(`#skills-tab-${name}`) }));
    const tabController = createSkillsTabsController({
      tabs,
      panels,
      onEnter: (name) => { void enterSkillsTab(name); }
    });
    for (const tab of tabs) tab.element?.addEventListener('click', () => tabController.select(tab.name));

    // One control serves both empty states, so it reads its intent from the state the last paint set
    // rather than from a listener bound to one of them.
    document.querySelector('#skills-library-empty-action')?.addEventListener('click', () => {
      const action = document.querySelector('#skills-library-empty-action')?.getAttribute('data-skills-action');
      if (action === 'discover') { tabController.select('discover'); return; }
      // `search('')` cancels a pending debounced keystroke. Without it a timer already scheduled with the
      // old query would fire after this reset and put the filter back.
      library.search('');
      query = ''; providerFilter = ''; stateFilter = ''; tagFilter = ''; sortKey = 'name';
      for (const [selector, value] of [
        ['#skills-library-search', ''], ['#skills-library-provider', ''], ['#skills-library-state', ''],
        ['#skills-library-tag', ''], ['#skills-library-sort', 'name']
      ]) {
        const field = document.querySelector(selector);
        if (field) field.value = value;
      }
      paintLibrary();
    });

    tabController.select('library');
  }
  async function loadOverview() {
    selectNavigation('overview');
    document.querySelector('#command-surface').hidden = true;
    insertRendered(content, renderOverviewSkeleton());
    // One bounded projection replaces the previous client-side fan-out; identity and the
    // server panel stay separate because they are not decision metrics.
    const [overviewResult, profile, server, metrics, reliability] = await Promise.allSettled([
      api('/overview'), api('/profile'), api('/server'), api('/metrics?window=24h'), api('/reliability')
    ]);
    const data = (result) => result.status === 'fulfilled' ? result.value.data : undefined;
    const identity = data(profile)?.identity ?? {};
    const readinessUrl = data(profile)?.readiness?.publicUrl;
    insertRendered(content, renderOverview({
      overview: data(overviewResult) ?? {},
      access: {
        name: identity.name ?? 'Not provided',
        email: identity.email ?? 'Not provided',
        sessionExpiresAt: data(profile)?.sessionExpiresAt,
        endpoint: typeof readinessUrl === 'string' && /^https:\/\//.test(readinessUrl) ? readinessUrl : undefined
      },
      server: data(server),
      metrics: data(metrics) ?? {},
      reliability: data(reliability) ?? {}
    }));
    await refreshApprovalsBadge();
  }
  async function loadIndex() {
    selectNavigation('workspaces'); document.querySelector('#command-surface').hidden = false;
    const parameters = new URLSearchParams(location.search); const query = { q: parameters.get('q') ?? '', status: parameters.get('status') ?? '', expiring: parameters.get('expiring') ?? '' };
    document.querySelector('#search').value = query.q; document.querySelector('#status').value = query.status;
    const result = await api('/workspaces'); insertRendered(content, renderWorkspaceIndex(result.data.workspaces, query));
    detail.hidden = true; document.querySelector('.app-shell').classList.remove('has-detail');
    document.querySelector('#clear-filters')?.addEventListener('click', () => { navigateTo('/dashboard'); });
    bindWorkspaceDrawerLinks(); document.querySelector('#last-updated').textContent = `Updated ${new Date().toLocaleTimeString()}`;
  }
  async function submitForm(form, pendingLabel, action, onSuccess) {
    const button = form.querySelector('button[type="submit"]'); const status = form.querySelector('.form-status'); const original = button.textContent;
    form.setAttribute('aria-busy', 'true'); button.disabled = true; button.textContent = pendingLabel; if (status) { status.textContent = pendingLabel; status.dataset.saveState = 'saving'; }
    try { await action(); if (status) { status.textContent = ''; status.dataset.saveState = 'saved'; } await onSuccess(); flashUpdated(); }
    catch (error) {
      // The page alert sits behind a modal's backdrop, so a form inside an open dialog
      // reports the failure in its own status line instead of leaving "Saving…" standing.
      const inDialog = Boolean(status && form.closest('dialog[open]'));
      if (status) {
        if (inDialog) status.dataset.saveState = 'error'; else delete status.dataset.saveState;
        status.textContent = inDialog ? errorText(error) : '';
      }
      if (!inDialog) showError(error);
    }
    finally { form.removeAttribute('aria-busy'); button.disabled = false; button.textContent = original; }
  }
  /**
   * The mutation cue: the region a mutation re-rendered crossfades once, so the operator
   * sees which part of the page moved. Guarded for the test double, which has no classList.
   */
  function flashUpdated(region = content) {
    if (!region?.classList) return;
    region.classList.remove('content-just-updated');
    void region.offsetWidth;
    region.classList.add('content-just-updated');
    globalThis.setTimeout(() => region.classList.remove('content-just-updated'), 900);
  }
  async function loadProjects() {
    selectNavigation('projects'); document.querySelector('#command-surface').hidden = true;
    setPageActions(renderPrimaryAction({ id: 'open-create-project', label: 'Create project', dialogId: 'create-project-dialog' }));
    const result = await api('/projects'); insertRendered(content, renderProjectIndex(result.data.projects));
    document.querySelector('#create-project-form').addEventListener('submit', (event) => {
      event.preventDefault(); const form = event.currentTarget; const values = new FormData(form);
      void submitForm(form, 'Creating…', async () => api('/projects', { method: 'POST', body: requestBody({ name: values.get('name'), expectedGeneration: 0 }) }), async () => { announce('Project created.'); await loadProjects(); });
    });
  }
  async function loadProject(projectId) {
    selectNavigation('projects'); document.querySelector('#command-surface').hidden = true;
    const [projectsResult, environmentsResult] = await Promise.all([api('/projects'), api(`/projects/${encodeURIComponent(projectId)}/environments`)]);
    const project = projectsResult.data.projects.find((item) => item.id === projectId);
    if (!project) throw Object.assign(new Error('Project not found or no longer available.'), { status: 404 });
    const environments = await Promise.all(environmentsResult.data.environments.map(async (environment) => {
      const result = await api(`/environments/${encodeURIComponent(environment.id)}/secrets`);
      return { ...environment, secrets: result.data.secrets, readiness: result.data.readiness };
    }));
    setTitle(project.name, 'Retained environments and write-only secret references.'); insertRendered(content, renderProjectDetail(project, environments));
    setPageActions(`<a class="page-action-link" href="/dashboard/projects/${encodeURIComponent(project.id)}/agent-policies">Agent policies</a>`);
    bindProjectControls(project, environments);
  }
  function bindProjectControls(project, environments = []) {
    document.querySelector('#create-environment-form').addEventListener('submit', (event) => {
      event.preventDefault(); const form = event.currentTarget; const values = new FormData(form);
      void submitForm(form, 'Creating…', async () => api(`/projects/${encodeURIComponent(project.id)}/environments`, { method: 'POST', body: requestBody({ name: values.get('name'), expectedGeneration: 0 }) }), async () => { announce('Environment created.'); await loadProject(project.id); });
    });
    for (const form of document.querySelectorAll('.create-secret-form')) form.addEventListener('submit', (event) => {
      event.preventDefault(); const current = event.currentTarget; const values = new FormData(current); const name = values.get('name'); const value = values.get('value'); const description = String(values.get('description') ?? '').trim() || null; resetWriteOnlyFields(current);
      void submitForm(current, 'Creating…', async () => api(`/environments/${encodeURIComponent(current.dataset.environmentId)}/secrets`, { method: 'POST', body: requestBody({ name, value, description, expectedGeneration: 0 }) }), async () => { announce('Secret reference created. Value was not retained in the page.'); await loadProject(project.id); });
    });
    for (const form of document.querySelectorAll('.rotate-secret-form')) form.addEventListener('submit', (event) => {
      event.preventDefault(); const current = event.currentTarget; const values = new FormData(current); const value = values.get('value'); const description = String(values.get('description') ?? '').trim() || undefined; resetWriteOnlyFields(current);
      void submitForm(current, 'Rotating…', async () => api(`/environments/${encodeURIComponent(current.dataset.environmentId)}/secrets/${encodeURIComponent(current.dataset.secretName)}`, { method: 'PUT', body: requestBody({ value, ...(description !== undefined ? { description } : {}), expectedGeneration: Number(current.dataset.generation) }) }), async () => { announce('Secret rotated. Value was not retained in the page.'); await loadProject(project.id); });
    });
    for (const form of document.querySelectorAll('.update-secret-desc-form')) form.addEventListener('submit', (event) => {
      event.preventDefault(); const current = event.currentTarget; const values = new FormData(current); const description = String(values.get('description') ?? '').trim() || null;
      void submitForm(current, 'Saving…', async () => api(`/environments/${encodeURIComponent(current.dataset.environmentId)}/secrets/${encodeURIComponent(current.dataset.secretName)}`, { method: 'PATCH', body: requestBody({ description, expectedGeneration: Number(current.dataset.generation) }) }), async () => { announce('Secret description updated.'); await loadProject(project.id); });
    });
    for (const button of document.querySelectorAll('.open-bulk-import')) button.addEventListener('click', () => {
      const env = environments.find((e) => e.id === button.dataset.environmentId) ?? { id: button.dataset.environmentId, secrets: [] };
      openBulkImport(env, project);
    });
    for (const button of document.querySelectorAll('.export-env-example')) button.addEventListener('click', async () => {
      const envId = button.dataset.environmentId;
      const envName = button.dataset.environmentName ?? 'environment';
      const result = await api(`/environments/${encodeURIComponent(envId)}/secrets`);
      const secrets = result.data?.secrets ?? [];
      const lines = [];
      for (const secret of secrets) {
        if (secret.description) {
          for (const line of secret.description.split('\n')) {
            lines.push(`# ${line.trim()}`);
          }
        }
        lines.push(`${secret.name}=`);
      }
      const blob = new globalThis.Blob([lines.join('\n') + '\n'], { type: 'text/plain;charset=utf-8' });
      const url = globalThis.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${envName.toLowerCase().replace(/[^a-z0-9_-]+/g, '-')}.env.example`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      globalThis.URL.revokeObjectURL(url);
      announce('.env.example exported.');
    });
    for (const button of document.querySelectorAll('.delete-secret')) button.addEventListener('click', (event) => confirmAction({ title: 'Delete secret reference?', description: 'Delete this write-only reference and its encrypted value?', target: button.dataset.secretName, label: 'Delete secret', pendingLabel: 'Deleting…', action: async () => { await api(`/environments/${encodeURIComponent(button.dataset.environmentId)}/secrets/${encodeURIComponent(button.dataset.secretName)}`, { method: 'DELETE', body: requestBody({ expectedGeneration: Number(button.dataset.generation) }) }); announce('Secret reference deleted.'); await loadProject(project.id); } }, event.currentTarget));
    for (const button of document.querySelectorAll('.delete-environment')) button.addEventListener('click', (event) => confirmAction({ title: 'Delete environment?', description: 'Delete this environment and its retained metadata?', target: button.dataset.environmentId, label: 'Delete environment', pendingLabel: 'Deleting…', action: async () => { await api(`/environments/${encodeURIComponent(button.dataset.environmentId)}`, { method: 'DELETE', body: requestBody({ expectedGeneration: Number(button.dataset.generation) }) }); announce('Environment deleted.'); await loadProject(project.id); } }, event.currentTarget));
    document.querySelector('#delete-project').addEventListener('click', (event) => confirmAction({ title: 'Delete project?', description: 'Delete this project and its retained environment metadata?', target: project.name, label: 'Delete project', pendingLabel: 'Deleting…', action: async () => { await api(`/projects/${encodeURIComponent(project.id)}`, { method: 'DELETE', body: requestBody({ expectedGeneration: project.generation }) }); navigateTo('/dashboard/projects'); } }, event.currentTarget));
  }
  async function loadGlobalSecrets() {
    selectNavigation('secrets');
    document.querySelector('#command-surface').hidden = true;
    setPageActions(renderPrimaryAction({ id: 'open-create-global-secret', label: 'Add global secret', dialogId: 'create-global-secret-dialog' }));
    const result = await api('/secrets');
    const secrets = result.data?.secrets ?? [];
    const readiness = result.data?.readiness;
    insertRendered(content, renderGlobalSecrets(secrets, readiness));
    bindGlobalSecretControls(secrets);
  }
  function bindGlobalSecretControls(secrets = []) {
    const createForm = document.querySelector('#create-global-secret-form');
    createForm?.addEventListener('submit', (event) => {
      event.preventDefault();
      const form = event.currentTarget;
      const values = new FormData(form);
      const name = values.get('name');
      const value = values.get('value');
      const description = String(values.get('description') ?? '').trim() || null;
      resetWriteOnlyFields(form);
      void submitForm(form, 'Creating…', async () => api('/secrets', { method: 'POST', body: requestBody({ name, value, description, expectedGeneration: 0 }) }), async () => {
        announce('Global secret created. Value was not retained in the page.');
        await loadGlobalSecrets();
      });
    });
    for (const form of document.querySelectorAll('.rotate-global-secret-form')) form.addEventListener('submit', (event) => {
      event.preventDefault();
      const current = event.currentTarget;
      const values = new FormData(current);
      const value = values.get('value');
      const description = String(values.get('description') ?? '').trim() || undefined;
      resetWriteOnlyFields(current);
      void submitForm(current, 'Rotating…', async () => api(`/secrets/${encodeURIComponent(current.dataset.secretName)}`, { method: 'PUT', body: requestBody({ value, ...(description !== undefined ? { description } : {}), expectedGeneration: Number(current.dataset.generation) }) }), async () => {
        announce('Global secret rotated. Value was not retained in the page.');
        await loadGlobalSecrets();
      });
    });
    for (const form of document.querySelectorAll('.update-global-secret-desc-form')) form.addEventListener('submit', (event) => {
      event.preventDefault();
      const current = event.currentTarget;
      const values = new FormData(current);
      const description = String(values.get('description') ?? '').trim() || null;
      void submitForm(current, 'Saving…', async () => api(`/secrets/${encodeURIComponent(current.dataset.secretName)}`, { method: 'PATCH', body: requestBody({ description, expectedGeneration: Number(current.dataset.generation) }) }), async () => {
        announce('Global secret description updated.');
        await loadGlobalSecrets();
      });
    });
    document.querySelector('#open-global-bulk-import')?.addEventListener('click', () => {
      openBulkImport({ id: 'global', secrets }, null);
    });
    document.querySelector('#export-global-env-example')?.addEventListener('click', async () => {
      const result = await api('/secrets');
      const currentSecrets = result.data?.secrets ?? [];
      const lines = [];
      for (const secret of currentSecrets) {
        if (secret.description) {
          for (const line of secret.description.split('\n')) {
            lines.push(`# ${line.trim()}`);
          }
        }
        lines.push(`${secret.name}=`);
      }
      const blob = new globalThis.Blob([lines.join('\n') + '\n'], { type: 'text/plain;charset=utf-8' });
      const url = globalThis.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'global.env.example';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      globalThis.URL.revokeObjectURL(url);
      announce('global.env.example exported.');
    });
    for (const button of document.querySelectorAll('.delete-global-secret')) button.addEventListener('click', (event) => confirmAction({
      title: 'Delete global secret?',
      description: 'Delete this global write-only reference and its encrypted value?',
      target: button.dataset.secretName,
      label: 'Delete secret',
      pendingLabel: 'Deleting…',
      action: async () => {
        await api(`/secrets/${encodeURIComponent(button.dataset.secretName)}`, { method: 'DELETE', body: requestBody({ expectedGeneration: Number(button.dataset.generation) }) });
        announce('Global secret deleted.');
        await loadGlobalSecrets();
      }
    }, event.currentTarget));
  }
  // Models & Budgets. The profile wizard and the credential dialog live in the static shell, so each
  // is bound once; the page body is re-rendered per load and wired through one delegated listener.
  let modelWizard;
  let modelCredentialDialog;
  // Each load renders new rows; a pricing check from an earlier load must not mark them.
  let modelsLoadToken = 0;
  async function loadModels() {
    const token = ++modelsLoadToken;
    selectNavigation('models');
    document.querySelector('#command-surface').hidden = true;
    setPageActions(renderModelsActions());
    // Profiles and keys are the page, so their failure is a failed load rather than an empty list.
    // Gateway status and the provider registry only enrich it.
    const [profilesRes, credentialsRes, statusRes, providersRes] = await Promise.all([
      listModelProfiles(),
      listModelCredentials(),
      getModelConfigStatus().catch(() => null),
      listModelProviders().catch(() => null)
    ]);
    const page = {
      profiles: profilesRes.data?.profiles ?? [],
      credentials: credentialsRes.data?.credentials ?? [],
      status: statusRes?.data?.status ?? null,
      providers: providersRes?.data?.providers ?? []
    };
    if (token !== modelsLoadToken) return;
    insertRendered(content, renderModelsPage(page));
    bindModelsPage(page);
    // Spend enriches the page: the panel loads on its own and reports its own failure.
    const spendSection = content.querySelector('#model-spend');
    if (spendSection) {
      void createSpendPanel({
        section: spendSection,
        insert: insertRendered,
        announce,
        confirm: confirmAction,
        profiles: page.profiles,
        api: { getSpend: getModelSpend, setPolicy: setModelSpendPolicy, deletePolicy: deleteModelSpendPolicy }
      }).load();
    }
  }
  const reloadModels = () => loadModels().catch(showError);

  function bindModelCredentialDialog() {
    if (modelCredentialDialog) return modelCredentialDialog;
    const dialog = document.querySelector('#model-credential-dialog');
    const form = document.querySelector('#model-credential-form');
    const providerSelect = document.querySelector('#model-credential-provider');
    const authSelect = document.querySelector('#model-credential-auth-mode');
    let providers = [];
    let invoker;
    // The registry, when it loaded, owns which auth headers a provider accepts.
    function syncAuthModes() {
      const definition = providers.find((entry) => entry.id === providerSelect.value);
      const modes = definition?.authModes ?? ['bearer', 'x-api-key'];
      insertRendered(authSelect, modes.map((mode) => `<option value="${escapeHtml(mode)}"${mode === (definition?.defaultAuthMode ?? 'bearer') ? ' selected' : ''}>${mode === 'bearer' ? 'Authorization: Bearer &lt;key&gt;' : 'X-API-Key: &lt;key&gt;'}</option>`).join(''));
    }
    providerSelect.addEventListener('change', syncAuthModes);
    document.querySelector('#cancel-model-credential')?.addEventListener('click', () => dialog.close());
    dialog.addEventListener('close', () => {
      form.reset();
      document.querySelector('#model-credential-key').value = '';
      invoker?.focus?.({ preventScroll: true });
    });
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const values = new FormData(form);
      const credentialId = String(values.get('credentialId') ?? '');
      const apiKey = String(values.get('apiKey') ?? '').trim();
      const expectedGeneration = Number(values.get('expectedGeneration') ?? 1);
      const payload = { label: String(values.get('label') ?? '').trim(), provider: values.get('provider'), authMode: values.get('authMode'), apiKey };
      // The key leaves the field as soon as it is read; a failed save asks for it again.
      document.querySelector('#model-credential-key').value = '';
      const rotate = Boolean(credentialId);
      void submitForm(form, rotate ? 'Rotating…' : 'Saving…', async () => (rotate ? rotateModelCredential(credentialId, { apiKey, expectedGeneration }) : createModelCredential(payload)), async () => {
        dialog.close();
        announce(rotate ? 'Provider credential rotated.' : 'Provider credential saved.');
        await reloadModels();
      });
    });
    modelCredentialDialog = {
      open({ credential = null, providerList = [], trigger } = {}) {
        providers = providerList;
        invoker = trigger;
        form.reset();
        document.querySelector('#model-credential-id').value = credential?.id ?? '';
        document.querySelector('#model-credential-generation').value = String(credential?.generation ?? 1);
        const label = document.querySelector('#model-credential-label');
        label.value = credential?.label ?? '';
        label.disabled = Boolean(credential);
        providerSelect.disabled = Boolean(credential);
        if (credential) providerSelect.value = credential.provider;
        syncAuthModes();
        authSelect.disabled = Boolean(credential);
        document.querySelector('#model-credential-title').textContent = credential ? `Rotate credential (${credential.label})` : 'Add provider credential';
        dialog.showModal();
        (credential ? document.querySelector('#model-credential-key') : label).focus();
      }
    };
    return modelCredentialDialog;
  }

  function bindModelsPage(page) {
    const credentialDialog = bindModelCredentialDialog();
    modelWizard ??= createModelWizard({
      dialog: document.querySelector('#model-profile-dialog'),
      insert: insertRendered,
      announce,
      onSaved: reloadModels,
      api: {
        listProviders: listModelProviders,
        createCredential: createModelCredential,
        searchCatalog: searchModelCatalog,
        refreshCatalog: refreshModelCatalog,
        verify: verifyModelConnection,
        createProfile: createModelProfile,
        updateProfile: updateModelProfile
      }
    });
    const openWizard = (mode, profile, trigger, options = {}) => modelWizard.open({ mode, profile, profiles: page.profiles, credentials: page.credentials, providers: page.providers, trigger, ...options });
    document.querySelector('#open-add-profile-btn')?.addEventListener('click', (event) => openWizard('create', null, event.currentTarget));
    document.querySelector('#open-add-credential-btn')?.addEventListener('click', (event) => credentialDialog.open({ providerList: page.providers, trigger: event.currentTarget }));
    document.querySelector('#models-page')?.addEventListener('click', (event) => {
      const button = event.target?.closest?.('[data-model-action]');
      if (!button) return;
      const action = button.dataset.modelAction;
      const profile = page.profiles.find((entry) => entry.id === button.dataset.profileId);
      const credential = page.credentials.find((entry) => entry.id === button.dataset.credentialId);
      if (action === 'add') openWizard('create', null, button);
      else if ((action === 'edit' || action === 'duplicate') && profile) openWizard(action, profile, button);
      // The repricing warning's action: an edit pre-filled with the catalog price, saved only by the operator.
      else if (action === 'review-price' && profile) openWizard('edit', profile, button, { useCatalogPrice: true });
      else if (action === 'verify' && profile) void verifyModelProfile(profile, button);
      else if ((action === 'activate' || action === 'disable') && profile) {
        void (async () => {
          button.disabled = true;
          try {
            await (action === 'activate' ? activateModelProfile : disableModelProfile)(profile.id, profile.generation);
            announce(action === 'activate' ? 'Model profile activated.' : 'Model profile disabled.');
            await reloadModels();
          } catch (error) { button.disabled = false; showError(error); }
        })();
      } else if (action === 'delete' && profile) {
        confirmAction({
          title: 'Delete model profile?', label: 'Delete profile', pendingLabel: 'Deleting…', target: profile.id,
          description: 'Permanently delete this subagent model profile and its verification results.',
          action: async () => { await deleteModelProfile(profile.id, profile.generation); announce('Model profile deleted.'); await reloadModels(); }
        }, button);
      } else if (action === 'rotate-credential' && credential) credentialDialog.open({ credential, providerList: page.providers, trigger: button });
      else if (action === 'delete-credential' && credential) {
        confirmAction({
          title: 'Delete provider credential?', label: 'Delete credential', pendingLabel: 'Deleting…', target: credential.id,
          description: 'Permanently delete this provider credential. Referenced profiles must be deleted first.',
          action: async () => { await deleteModelCredential(credential.id, credential.generation ?? 1); announce('Provider credential deleted.'); await reloadModels(); }
        }, button);
      }
    });
  }

  async function verifyModelProfile(profile, button) {
    const label = button.textContent;
    button.disabled = true;
    button.textContent = 'Verifying…';
    try {
      const result = await verifyModelConnection({ profileId: profile.id });
      announce(`${profile.displayName}: connection ${verificationLabel(result?.data?.outcome).toLowerCase()}.`);
      await reloadModels();
    } catch (error) {
      button.disabled = false;
      button.textContent = label;
      showError(error);
    }
  }
  async function loadArtifacts() {
    selectNavigation('artifacts'); document.querySelector('#command-surface').hidden = true;
    setPageActions(renderPrimaryAction({ id: 'open-create-snapshot', label: 'Create snapshot', dialogId: 'snapshot-dialog' }));
    const parameters = new URLSearchParams(location.search); const cursor = parameters.get('cursor');
    const result = await api(`/artifacts?limit=50${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`); insertRendered(content, renderArtifactIndex(result.data.artifacts, result.cursor));
    const form = document.querySelector('#snapshot-form'); form.addEventListener('submit', (event) => {
      event.preventDefault(); const values = new FormData(form); const retention = String(values.get('retentionSeconds') ?? '').trim();
      const body = { workspaceId: values.get('workspaceId'), path: values.get('path'), logicalName: values.get('logicalName'), ...(retention ? { retentionSeconds: Number(retention) } : {}), expectedGeneration: 0 };
      void submitForm(form, 'Creating snapshot…', async () => api('/artifacts', { method: 'POST', body: requestBody(body) }), async () => { announce('Retained artifact snapshot created.'); navigateTo('/dashboard/artifacts'); });
    });
    for (const button of document.querySelectorAll('.delete-artifact')) button.addEventListener('click', (event) => confirmAction({ title: 'Delete retained artifact?', description: 'Delete this bounded snapshot before its retention expiry?', target: button.dataset.artifactId, label: 'Delete artifact', pendingLabel: 'Deleting…', action: async () => { await api(`/artifacts/${encodeURIComponent(button.dataset.artifactId)}`, { method: 'DELETE', body: requestBody({ expectedGeneration: Number(button.dataset.generation) }) }); await loadArtifacts(); announce('Artifact deleted.'); } }, event.currentTarget));
    document.querySelector('#load-more-artifacts')?.addEventListener('click', (event) => { navigateTo(`/dashboard/artifacts?cursor=${encodeURIComponent(event.currentTarget.dataset.cursor)}`); });
  }
  async function loadAudit() {
    selectNavigation('audit'); document.querySelector('#command-surface').hidden = true;
    const parameters = new URLSearchParams(location.search); const cursor = parameters.get('cursor');
    const result = await api(`/audit?limit=50${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`); insertRendered(content, renderAuditIndex(result.data.events, result.cursor));
    document.querySelector('#load-more-audit')?.addEventListener('click', (event) => { navigateTo(`/dashboard/audit?cursor=${encodeURIComponent(event.currentTarget.dataset.cursor)}`); });
  }
  async function loadApiKeys() {
    selectNavigation('api-keys');
    document.querySelector('#command-surface').hidden = true;
    const result = await api('/api-keys'); apiKeyPageData = result.data; insertRendered(content, renderApiKeyIndex(apiKeyPageData)); bindApiKeyControls();
    // The key limit and gateway readiness decide whether creating another key is
    // even possible; the action states that instead of failing on submit.
    const activeKeys = (Array.isArray(apiKeyPageData?.keys) ? apiKeyPageData.keys : []).filter((key) => key?.state === 'ACTIVE').length;
    const blocked = apiKeyPageData?.readiness?.ready === false || activeKeys >= 10;
    setPageActions(renderPrimaryAction({ id: 'open-create-api-key', label: 'Create API key', dialogId: 'create-api-key-dialog', disabled: blocked }));
  }
  function bindApiKeyControls() {
    const form = document.querySelector('#create-api-key-form');
    form.addEventListener('submit', (event) => {
      event.preventDefault(); const current = event.currentTarget; const invoker = current.querySelector('button[type="submit"]'); let created;
      void submitForm(current, 'Creating key…', async () => {
        created = await api('/api-keys', { method: 'POST', body: requestBody(apiKeyCreateInput(current)) });
        if (typeof created?.data?.apiKey !== 'string') throw new Error('The new API key was unavailable. Create a replacement key.');
      }, async () => {
        const apiKey = created.data.apiKey; const metadata = created.data.key;
        created = undefined;
        const previousKeys = Array.isArray(apiKeyPageData?.keys) ? apiKeyPageData.keys : [];
        current.reset(); apiKeyPageData = { ...apiKeyPageData, keys: [metadata, ...previousKeys.filter((key) => key.id !== metadata.id)] };
        insertRendered(content, renderApiKeyIndex(apiKeyPageData)); bindApiKeyControls();
        apiKeyReveal.open(apiKey, document.querySelector('#create-api-key-submit') ?? invoker);
        announce('API key created. Copy it now; it will not be shown again.');
      });
    });
    for (const button of document.querySelectorAll('.revoke-api-key')) button.addEventListener('click', (event) => confirmAction({
      title: 'Revoke API key?', description: 'This key will stop authenticating on the next request. Revocation cannot be undone.',
      target: button.dataset.keyName, label: 'Revoke API key', pendingLabel: 'Revoking…',
      action: async () => {
        await api(`/api-keys/${encodeURIComponent(button.dataset.keyId)}`, { method: 'DELETE', body: requestBody({ expectedGeneration: Number(button.dataset.generation) }) });
        announce('API key revoked.'); await loadApiKeys();
      }
    }, event.currentTarget));
  }
  async function loadGitHub() {
    selectNavigation('integrations'); document.querySelector('#command-surface').hidden = true;
    const callback = githubCallbackParameters(location.search);
    if (location.search) history.replaceState({}, '', '/dashboard/integrations/github');
    const outcome = await resolveGitHubCallback({
      callback, origin: location.origin,
      read: () => api('/github'), post: (path, body) => api(path, { method: 'POST', body: requestBody(body) }),
      authorize: authorizeGitHub, announce, reportError: showError,
      showPending: () => insertRendered(content, renderGitHub({ configured: true, installation: null, repositories: [] }, true))
    });
    if (outcome.redirected) return;
    // The query was already replaced, so a re-render can never resend one-time state/code.
    insertRendered(content, renderGitHub(outcome.status, false, outcome.notice, location.origin));
    setPageActions(renderGitHubActions(outcome.status));
    bindGitHubControls();
  }
  /** GitHub's pages are followed only over HTTPS on github.com itself, with no embedded credentials or port. */
  function githubDestination(value, message) {
    let destination;
    try {
      destination = new URL(value);
    } catch {
      throw new Error(message);
    }
    if (destination.protocol !== 'https:' || destination.hostname !== 'github.com' || destination.username || destination.password || destination.port) throw new Error(message);
    return destination.toString();
  }
  async function authorizeGitHub(body) {
    const result = await api('/github/authorize', { method: 'POST', body: requestBody(body) });
    location.assign(githubDestination(result.data.url, 'GitHub authorization URL was invalid.'));
  }
  function bindGitHubControls() {
    const userConnect = document.querySelector('#github-user-connect');
    if (userConnect) {
      userConnect.addEventListener('click', async (event) => {
        const button = event.currentTarget; const originalText = button.textContent;
        button.disabled = true; button.textContent = 'Opening GitHub…';
        // The body is exactly the user purpose; the runner reads the purpose of the return from its stored state.
        try { await authorizeGitHub({ purpose: 'user' }); }
        catch (error) { showError(error); button.disabled = false; button.textContent = originalText; }
      });
    }
    const userDisconnect = document.querySelector('#github-user-disconnect');
    if (userDisconnect) {
      userDisconnect.addEventListener('click', (event) => confirmAction({
        title: 'Disconnect GitHub user authorization?',
        description: 'Cloud Harness will stop using your GitHub account and delete the stored authorization. You can connect again at any time.',
        target: `@${userDisconnect.dataset.login}`,
        label: 'Disconnect',
        pendingLabel: 'Disconnecting…',
        action: async () => {
          await api('/github/user/disconnect', { method: 'POST', body: requestBody({}) });
          announce('GitHub user disconnected.');
          await loadGitHub();
        }
      }, event.currentTarget));
    }
    const verifyButton = document.querySelector('#github-verify');
    if (verifyButton) {
      verifyButton.addEventListener('click', async (event) => {
        const button = event.currentTarget; const originalText = button.textContent;
        button.disabled = true; button.textContent = 'Verifying…';
        try { await authorizeGitHub({ installationId: button.dataset.installationId }); }
        catch (error) { showError(error); button.disabled = false; button.textContent = originalText; }
      });
    }
    const form = document.querySelector('#github-setup-form');
    if (form) {
      form.addEventListener('submit', (event) => {
        event.preventDefault(); const values = new FormData(form); const expectedAccountId = String(values.get('expectedAccountId') ?? '').trim();
        void submitForm(form, 'Preparing connection…', async () => {
          const result = await api('/github/setup', { method: 'POST', body: requestBody(expectedAccountId ? { expectedAccountId } : {}) });
          location.assign(githubDestination(result.data.url, 'GitHub setup URL was invalid.'));
        }, async () => {});
      });
    }
    const reconcileAllButton = document.querySelector('#reconcile-github');
    if (reconcileAllButton) {
      reconcileAllButton.addEventListener('click', async (event) => {
        const button = event.currentTarget;
        const originalText = button.textContent;
        button.disabled = true;
        button.textContent = 'Reconciling…';
        try { await api('/github/reconcile', { method: 'POST', body: requestBody({}) }); announce('GitHub installations reconciled.'); await loadGitHub(); }
        catch (error) { showError(error); } finally { button.disabled = false; button.textContent = originalText; }
      });
    }
    for (const button of document.querySelectorAll('.reconcile-installation')) {
      button.addEventListener('click', async (event) => {
        const btn = event.currentTarget; btn.disabled = true; btn.textContent = 'Reconciling…';
        try {
          await api('/github/reconcile', { method: 'POST', body: requestBody({ installationId: btn.dataset.installationId }) });
          announce('GitHub installation reconciled.');
          await loadGitHub();
        } catch (error) { showError(error); } finally { btn.disabled = false; btn.textContent = 'Reconcile'; }
      });
    }
    for (const button of document.querySelectorAll('.disconnect-installation')) {
      button.addEventListener('click', (event) => confirmAction({
        title: 'Disconnect GitHub App installation?',
        description: 'Disconnect this account/organization and remove associated repository authorizations?',
        target: `${button.dataset.account ?? 'Installation'} (ID ${button.dataset.installationId})`,
        label: 'Disconnect',
        pendingLabel: 'Disconnecting…',
        action: async () => {
          await api('/github/disconnect', { method: 'POST', body: requestBody({ installationId: button.dataset.installationId }) });
          announce('GitHub installation disconnected.');
          await loadGitHub();
        }
      }, event.currentTarget));
    }
  }
  async function loadChangelog() {
    selectNavigation('changelog'); document.querySelector('#command-surface').hidden = true;
    const result = await api('/changelog'); insertRendered(content, renderChangelog({ ...result.data, truncated: result.truncated === true }));
  }
  async function loadProfile() {
    selectNavigation('profile'); document.querySelector('#command-surface').hidden = true;
    const result = await api('/profile'); insertRendered(content, renderProfile(result.data)); bindProfileControls();
  }
  function saveDisplayName(value) {
    return api('/preferences', { method: 'PUT', body: requestBody({ displayName: value }) });
  }
  function bindProfileControls() {
    const form = document.querySelector('#profile-name-form');
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const value = String(new FormData(event.currentTarget).get('displayName') ?? '').trim();
      void submitForm(form, 'Saving…', () => saveDisplayName(value), async () => { announce('Display name updated.'); await refreshIdentity(); await loadProfile(); });
    });
    document.querySelector('#clear-display-name').addEventListener('click', () => {
      void submitForm(form, 'Saving…', () => saveDisplayName(''), async () => { announce('Display name reset to your sign-on name.'); await refreshIdentity(); await loadProfile(); });
    });
  }
  let settingsPageData;
  let settingsReadiness;
  let settingsOAuth;
  let settingsTypesafe;
  // A provider outage must not hide the rest of Settings, so the OAuth read fails
  // into its own panel rather than the page.
  async function fetchOAuthSettings() {
    try {
      const { data } = await api('/settings/oauth');
      return { view: data };
    } catch (error) {
      return { view: undefined, error: error?.message ?? 'OAuth session settings are temporarily unavailable.' };
    }
  }
  // The TypeSafe panel needs both reads: status for the facts, and the credential list for the id and
  // generation a rotation or removal must name. Either failing fails into the panel, not the page.
  async function fetchTypesafeSettings() {
    const [status, credentials] = await Promise.allSettled([getTypesafeStatus(), listIntegrationCredentials()]);
    const view = status.status === 'fulfilled' ? { status: status.value.data } : {};
    if (status.status === 'rejected') return { ...view, error: `TypeSafe status is unavailable: ${status.reason?.message ?? 'the request failed.'}` };
    if (credentials.status === 'rejected') return { ...view, error: `TypeSafe key storage is unavailable: ${credentials.reason?.message ?? 'the request failed.'}` };
    const list = Array.isArray(credentials.value.data?.credentials) ? credentials.value.data.credentials : [];
    return { ...view, credential: list.find((credential) => credential.integration === 'typesafe') };
  }
  async function loadSettings() {
    selectNavigation('settings');
    document.querySelector('#command-surface').hidden = true;
    insertRendered(content, '<div class="skeleton tile" aria-hidden="true"></div>');
    const [{ data }, oauth, typesafe] = await Promise.all([api('/settings'), fetchOAuthSettings(), fetchTypesafeSettings()]);
    settingsPageData = data;
    settingsOAuth = oauth;
    settingsTypesafe = typesafe;
    settingsReadiness = undefined;
    renderSettingsView();
    setPageActions('<a class="page-action-link" href="/dashboard/settings/agent-policies">Agent policies</a>');
  }
  /**
   * Settings > Agent policies without a project id, Project > Agent policies with one. The editor owns its
   * own element, so its delegated listeners go away with the page instead of piling up on `content`.
   */
  async function loadAgentPolicies(projectId) {
    selectNavigation(projectId ? 'projects' : 'agent-policies');
    document.querySelector('#command-surface').hidden = true;
    let projectNames = {};
    if (projectId) {
      const project = (await api('/projects')).data.projects.find((item) => item.id === projectId);
      // A deleted project can still hold a policy; the page stays reachable so the owner can remove it.
      setTitle(project ? `Agent policies: ${project.name}` : 'Agent policies', 'The project policy narrows the global execution policy for agents working on this project.');
      setPageActions(`<a class="page-action-link" href="/dashboard/projects/${encodeURIComponent(projectId)}">Back to project</a>`);
    } else {
      projectNames = Object.fromEntries((await api('/projects')).data.projects.map((item) => [item.id, item.name]));
    }
    insertRendered(content, '<div id="agent-policy-root"></div>');
    const root = content.querySelector('#agent-policy-root');
    await createAgentPolicyEditor({ root, insert: insertRendered, api, announce, confirm: confirmAction, scope: projectId ? 'project' : 'global', projectId: projectId ?? null, projectNames }).load();
  }
  function renderSettingsView() {
    clearGeminiCredentials();
    insertRendered(content, renderSettings(settingsPageData, settingsReadiness, settingsOAuth, settingsTypesafe));
    bindSettingsControls();
    bindLifecycleSettingsControls();
    bindOAuthSettingsControls();
    bindOAuthRedirectControls();
    bindGeminiClientControls();
    bindTypesafeSettingsControls();
  }
  function typesafeStatus(message) {
    const status = document.querySelector('#typesafe-status');
    if (status) status.textContent = message;
  }
  /** Re-read both sources after any change, so the panel shows what the runner stored, not what was sent. */
  async function refreshTypesafeSettings(message) {
    settingsTypesafe = await fetchTypesafeSettings();
    renderSettingsView();
    typesafeStatus(message);
  }
  function bindTypesafeSettingsControls() {
    const form = document.querySelector('#typesafe-form');
    if (!form) return;
    const key = form.querySelector('#typesafe-key');
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const value = key.value;
      if (value.trim() === '') {
        typesafeStatus('Enter the TypeSafe API key to save.');
        key.focus();
        return;
      }
      const button = form.querySelector('#typesafe-save');
      const credential = settingsTypesafe?.credential;
      const original = button.textContent;
      button.disabled = true; button.textContent = 'Saving…';
      typesafeStatus('Saving…');
      void (async () => {
        try {
          if (credential) await rotateIntegrationCredential(credential.id, { value, expectedGeneration: credential.generation });
          else await createIntegrationCredential({ integration: 'typesafe', label: 'TypeSafe', value, expectedGeneration: 0 });
          key.value = '';
          await refreshTypesafeSettings(credential ? 'TypeSafe key replaced.' : 'TypeSafe key saved.');
        } catch (error) {
          // The value never stays in the field after a failure either, so it cannot be resubmitted by accident.
          key.value = '';
          if (error?.status === 409) await refreshTypesafeSettings('The TypeSafe key changed after you opened Settings. The panel now shows the current state; enter the key again.');
          else typesafeStatus(error?.message ?? 'The TypeSafe key could not be saved.');
        } finally {
          if (button.isConnected) { button.disabled = false; button.textContent = original; }
        }
      })();
    });
    document.querySelector('#typesafe-remove')?.addEventListener('click', (event) => {
      const credential = settingsTypesafe?.credential;
      if (!credential) return;
      confirmAction({
        title: 'Remove TypeSafe key?',
        description: 'Delete the stored TypeSafe API key. Skill suggestions and the Decision Plane stop calling TypeSafe for your account until you save a new key.',
        target: credential.label,
        label: 'Remove key',
        pendingLabel: 'Removing…',
        action: async () => {
          await deleteIntegrationCredential(credential.id, credential.generation);
          announce('TypeSafe key removed.');
          await refreshTypesafeSettings('TypeSafe key removed.');
        }
      }, event.currentTarget);
    });
  }
  function oauthStatus(message) {
    const status = document.querySelector('#settings-oauth-status');
    if (status) status.textContent = message;
  }
  async function oauthAction(button, pendingLabel, action) {
    const original = button.textContent;
    button.disabled = true; button.textContent = pendingLabel;
    oauthStatus(pendingLabel);
    try { await action(); }
    catch (error) { oauthStatus(error?.message ?? 'The OAuth settings could not be saved.'); }
    finally { button.disabled = false; button.textContent = original; }
  }
  /** Save, then show only what the provider returned on read-back. */
  async function saveOAuthSettings(button, body, savedMessage) {
    await oauthAction(button, 'Saving…', async () => {
      const { data } = await api('/settings/oauth', { method: 'POST', body: requestBody(body) });
      settingsOAuth = { view: data };
      renderSettingsView();
      oauthStatus(savedMessage);
    });
  }
  function bindOAuthSettingsControls() {
    const view = settingsOAuth?.view;
    document.querySelector('#reload-settings-oauth')?.addEventListener('click', (event) => {
      void oauthAction(event.currentTarget, 'Reloading…', async () => {
        settingsOAuth = await fetchOAuthSettings();
        renderSettingsView();
        oauthStatus(settingsOAuth.view ? 'Reloaded from the provider.' : settingsOAuth.error);
      });
    });
    const form = document.querySelector('#settings-oauth-form');
    if (!form || !view) return;
    const persistent = form.querySelector('#settings-oauth-persistent');
    const grant = form.querySelector('#settings-oauth-grant');
    const hours = form.querySelector('#settings-oauth-grant-hours');
    const minutes = form.querySelector('#settings-oauth-token-minutes');
    const syncDisabled = () => {
      grant.disabled = persistent.checked;
      hours.disabled = persistent.checked || grant.value !== 'custom';
    };
    persistent.addEventListener('change', syncDisabled);
    grant.addEventListener('change', syncDisabled);
    const bounds = view.capabilities.tokenLifetime;
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const tokenSeconds = Math.round(Number(minutes.value) * 60);
      if (!Number.isInteger(tokenSeconds) || tokenSeconds < bounds.minSeconds || tokenSeconds > bounds.maxSeconds) {
        oauthStatus(`The access-token lifetime must be between ${bounds.minSeconds / 60} and ${bounds.maxSeconds / 60} minutes.`);
        minutes.focus();
        return;
      }
      let selection = { mode: 'provider-maximum' };
      if (!persistent.checked) {
        const seconds = grant.value === 'custom' ? Math.round(Number(hours.value) * 3_600) : Number(grant.value);
        const maxSeconds = view.capabilities.maxGrantSeconds;
        if (!Number.isInteger(seconds) || seconds < view.capabilities.minGrantSeconds || (maxSeconds !== null && seconds > maxSeconds)) {
          oauthStatus(`The grant duration must be between ${view.capabilities.minGrantSeconds / 3_600} hour(s) and ${maxSeconds === null ? 'the provider maximum' : `${maxSeconds / 3_600} hours`}.`);
          hours.focus();
          return;
        }
        selection = { mode: 'custom', seconds };
      }
      void saveOAuthSettings(form.querySelector('#save-settings-oauth'), { grant: selection, tokenLifetimeSeconds: tokenSeconds, expectedRevision: view.revision }, 'OAuth settings saved and confirmed by the provider.');
    });
    document.querySelector('#adopt-settings-oauth')?.addEventListener('click', (event) => {
      void saveOAuthSettings(event.currentTarget, { grant: { mode: 'provider-maximum' }, tokenLifetimeSeconds: bounds.defaultSeconds, expectedRevision: view.revision }, 'Default adopted: clients stay signed in for the provider maximum.');
    });
  }
  /** Save the whole allowlist, then show only what the provider returned on read-back. */
  async function postOAuthRedirects(body) {
    const { data } = await api('/settings/oauth/redirect-uris', { method: 'POST', body: requestBody(body) });
    settingsOAuth = { view: data };
    renderSettingsView();
    oauthStatus('Redirect URIs saved and confirmed by the provider.');
  }
  function bindOAuthRedirectControls() {
    const view = settingsOAuth?.view;
    const form = document.querySelector('#settings-oauth-redirects-form');
    const redirect = view?.redirectUris;
    if (!form || !redirect) return;
    const field = form.querySelector('#settings-oauth-redirect-uris');
    const presets = Array.isArray(redirect.presets) ? redirect.presets : [];
    const boxes = [...form.querySelectorAll('input[data-preset]')].map((box) => [presets.find((preset) => preset.id === box.dataset.preset), box]).filter(([preset]) => preset);
    // A partly listed preset shows as indeterminate, which only the DOM property can express.
    const syncPresets = () => {
      const uris = parseRedirectUriLines(field.value);
      for (const [preset, box] of boxes) {
        const state = redirectPresetState(preset, uris);
        box.checked = state === 'on';
        box.indeterminate = state === 'partial';
      }
    };
    for (const [preset, box] of boxes) {
      box.addEventListener('change', () => {
        field.value = toggleRedirectPreset(parseRedirectUriLines(field.value), preset, box.checked).join('\n');
        syncPresets();
      });
    }
    field.addEventListener('input', syncPresets);
    syncPresets();
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const saved = Array.isArray(redirect.uris) ? redirect.uris : [];
      const uris = parseRedirectUriLines(field.value);
      if (uris.length === saved.length && uris.every((uri) => saved.includes(uri))) {
        oauthStatus('No changes to save.');
        return;
      }
      const body = { uris, expectedRevision: view.revision };
      const button = form.querySelector('#save-settings-oauth-redirects');
      const removed = saved.filter((uri) => !uris.includes(uri));
      if (removed.length === 0) {
        void oauthAction(button, 'Saving…', () => postOAuthRedirects(body));
        return;
      }
      confirmAction({
        title: `Remove ${removed.length} redirect URI${removed.length === 1 ? '' : 's'}?`,
        description: 'Clients that use these callbacks may no longer be able to register or complete a new sign-in, unless another listed URI or loopback setting still allows them.',
        target: removed.join('\n'),
        label: 'Save and remove',
        pendingLabel: 'Saving…',
        action: () => postOAuthRedirects(body)
      }, button);
    });
  }
  /**
   * Creates a Gemini OAuth client and shows its ID and secret once, through DOM properties
   * only. Dismissing, leaving the page, or any re-render of Settings drops them.
   */
  function bindGeminiClientControls() {
    const form = document.querySelector('#settings-oauth-gemini-form');
    const result = document.querySelector('#settings-oauth-gemini-result');
    if (!form || !result) return;
    const field = form.querySelector('#settings-oauth-gemini-uri');
    const idField = result.querySelector('#settings-oauth-gemini-id');
    const secretField = result.querySelector('#settings-oauth-gemini-secret');
    wipeGeminiInputs = () => { idField.value = ''; secretField.value = ''; result.hidden = true; };
    const clear = clearGeminiCredentials;
    const copy = (input, label) => {
      const failed = () => { clear(); oauthStatus(`The ${label.toLowerCase()} could not be copied, so the credentials were cleared. Create another client.`); };
      // Without the Clipboard API (insecure context, old browser) the failure branch still clears the secret.
      if (!globalThis.navigator.clipboard?.writeText) { failed(); return; }
      void globalThis.navigator.clipboard.writeText(input.value).then(() => oauthStatus(`${label} copied.`), failed);
    };
    result.querySelector('#copy-settings-oauth-gemini-id').addEventListener('click', () => copy(idField, 'Client ID'));
    result.querySelector('#copy-settings-oauth-gemini-secret').addEventListener('click', () => copy(secretField, 'Client secret'));
    result.querySelector('#dismiss-settings-oauth-gemini').addEventListener('click', () => { clear(); oauthStatus('Credentials cleared from this page.'); });
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const redirectUri = field.value.trim();
      if (!GEMINI_REDIRECT_URI_PATTERN.test(redirectUri)) {
        oauthStatus('Paste the redirect URI from Gemini: https://oauth-redirect.googleusercontent.com/r/…');
        field.focus();
        return;
      }
      const generation = geminiGeneration;
      void oauthAction(form.querySelector('#create-settings-oauth-gemini'), 'Creating…', async () => {
        const { data } = await api('/settings/oauth/clients', { method: 'POST', body: requestBody({ client: 'gemini', redirectUri }) });
        // Navigation, a re-render, or a dismiss since the request started: drop the answer.
        if (generation !== geminiGeneration || !secretField.isConnected) return;
        if (typeof data?.clientId !== 'string' || typeof data?.clientSecret !== 'string' || data?.redirectUri !== redirectUri) {
          throw new Error('The new client credentials were unavailable. Create another client.');
        }
        field.value = '';
        idField.value = data.clientId;
        secretField.value = data.clientSecret;
        result.hidden = false;
        oauthStatus('Gemini client created. Copy its ID and secret now.');
      });
    });
  }
  function lifecycleStatus(message) {
    const status = document.querySelector('#settings-lifecycle-status');
    if (status) status.textContent = message;
  }
  async function reloadLifecycleSettings(message) {
    try {
      const { data } = await api('/settings');
      settingsPageData = data;
      renderSettingsView();
      lifecycleStatus(message);
    } catch (error) {
      lifecycleStatus(`${message} Reloading failed: ${error?.message ?? 'the request failed.'} Reload the page.`);
    }
  }
  /** Save, then re-render from the runner's read-back; a stale revision reloads the panel instead of retrying. */
  async function saveLifecycleSettings(button, workspaceLifecycle, savedMessage) {
    const original = button.textContent;
    button.disabled = true; button.textContent = 'Saving…';
    lifecycleStatus('Saving…');
    try {
      const { data } = await api('/settings', { method: 'POST', body: requestBody({ workspaceLifecycle }) });
      settingsPageData = data;
      renderSettingsView();
      lifecycleStatus(`${savedMessage} ${workspaceLifecycleSummary(data?.workspaceLifecycle)}`.trim());
    } catch (error) {
      if (error?.status === 409) await reloadLifecycleSettings('These settings changed elsewhere after you opened Settings. The panel now shows the current values; review them and save again.');
      else lifecycleStatus(error?.message ?? 'The workspace lifecycle settings could not be saved.');
    } finally {
      if (button.isConnected) { button.disabled = false; button.textContent = original; }
    }
  }
  function bindLifecycleSettingsControls() {
    const view = settingsPageData?.workspaceLifecycle;
    const form = document.querySelector('#settings-lifecycle-form');
    if (!form || !isWorkspaceLifecycleView(view)) return;
    const grace = form.querySelector('#settings-lifecycle-grace');
    const acknowledge = form.querySelector('#settings-lifecycle-ack');
    const acknowledgeBlock = form.querySelector('#settings-lifecycle-ack-block');
    const values = () => Object.fromEntries(WORKSPACE_LIFECYCLE_FIELDS.map((field) => [field.name, form.querySelector(`#${field.id}`).value]));
    const targets = [...WORKSPACE_LIFECYCLE_FIELDS.map((field) => ({ key: field.name, id: field.id })), { key: 'acknowledgeImmediateClose', id: 'settings-lifecycle-ack' }];
    const showErrors = (errors) => {
      for (const { key, id } of targets) {
        const input = form.querySelector(`#${id}`);
        const message = form.querySelector(`#${id}-error`);
        if (errors[key]) input.setAttribute('aria-invalid', 'true');
        else input.removeAttribute('aria-invalid');
        if (message) message.textContent = errors[key] ?? '';
      }
    };
    form.addEventListener('input', () => {
      // Any spelling of zero (0, 00, 0.0) needs the acknowledgement, so it must be visible for all of them.
      acknowledgeBlock.hidden = !(grace.value.trim() !== '' && Number(grace.value.trim()) === 0);
      // The acknowledgement is asked for at save time, not while the operator is still typing.
      const { errors } = workspaceLifecycleUpdateInput(view, values(), true);
      showErrors(errors);
    });
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const { errors, body } = workspaceLifecycleUpdateInput(view, values(), acknowledge.checked);
      showErrors(errors);
      const invalid = targets.find(({ key }) => errors[key]);
      if (invalid) {
        lifecycleStatus('Fix the highlighted fields before saving.');
        form.querySelector(`#${invalid.id}`).focus();
        return;
      }
      if (!body) { lifecycleStatus('No changes to save.'); return; }
      void saveLifecycleSettings(form.querySelector('#save-settings-lifecycle'), body, 'Workspace lifecycle settings saved.');
    });
    document.querySelector('#reset-settings-lifecycle').addEventListener('click', (event) => {
      const reset = workspaceLifecycleResetInput(view);
      if (reset.error) { lifecycleStatus(reset.error); return; }
      void saveLifecycleSettings(event.currentTarget, reset.body, 'Runner values restored.');
    });
  }
  function settingsStatus(message) {
    const status = document.querySelector('#settings-status');
    if (status) status.textContent = message;
  }
  async function settingsAction(button, pendingLabel, action) {
    const original = button.textContent;
    button.disabled = true; button.textContent = pendingLabel;
    settingsStatus(pendingLabel);
    try { await action(); }
    catch (error) { settingsStatus(''); showError(error); }
    finally { button.disabled = false; button.textContent = original; }
  }
  function bindSettingsControls() {
    document.querySelector('#save-settings-network-profile').addEventListener('click', (event) => {
      const selected = document.querySelector('#settings-network-profile').value;
      void settingsAction(event.currentTarget, 'Saving…', async () => {
        const { data } = await api('/settings', { method: 'POST', body: requestBody({ defaultNetworkProfile: selected === '' ? null : selected }) });
        settingsPageData = data;
        renderSettingsView();
        settingsStatus(selected === '' ? 'Runner default restored.' : 'Default network profile saved.');
      });
    });
    document.querySelector('#reset-settings-network-profile').addEventListener('click', (event) => {
      void settingsAction(event.currentTarget, 'Resetting…', async () => {
        const { data } = await api('/settings', { method: 'POST', body: requestBody({ defaultNetworkProfile: null }) });
        settingsPageData = data;
        renderSettingsView();
        settingsStatus('Runner default restored.');
      });
    });
    document.querySelector('#check-settings-network').addEventListener('click', (event) => {
      void settingsAction(event.currentTarget, 'Checking…', async () => {
        const { data } = await api('/settings/network-check', { method: 'POST', body: requestBody({}) });
        settingsReadiness = data;
        renderSettingsView();
        settingsStatus(data.ready === true ? 'Egress readiness confirmed.' : `Egress is not ready: ${data.reason ?? 'the readiness probe reported no reason'}`);
      });
    });
  }
  let currentKnowledgeItem;
  async function loadKnowledge(activeTab = 'all') {
    selectNavigation('knowledge');
    document.querySelector('#command-surface').hidden = true;

    const parameters = new URLSearchParams(location.search);
    const kind = parameters.get('kind') || (activeTab === 'memories' ? 'memory' : activeTab === 'journals' ? 'journal' : undefined);
    const scope = parameters.get('scope') || undefined;
    const projectId = parameters.get('projectId') || undefined;
    const query = parameters.get('q') || '';
    const cursor = parameters.get('cursor') || undefined;

    let data;
    if (activeTab === 'graph') {
      data = { items: [] };
    } else if (query) {
      const searchRes = await searchKnowledge({
        query,
        ...(kind ? { kinds: [kind] } : {}),
        ...(scope ? { scope } : {}),
        ...(projectId ? { projectId } : {}),
        ...(cursor ? { cursor } : {})
      }).catch(() => ({ data: { results: [] } }));
      data = searchRes.data ?? { results: [] };
    } else {
      const listRes = await listKnowledge({
        ...(kind ? { kind } : {}),
        ...(scope ? { scope } : {}),
        ...(projectId ? { projectId } : {}),
        ...(cursor ? { cursor } : {})
      }).catch(() => ({ data: { items: [] } }));
      data = listRes.data ?? { items: [] };
    }

    insertRendered(content, renderKnowledgeIndex(data, { q: query, kind, scope, projectId }, activeTab));
    bindKnowledgeIndexControls(activeTab);

    if (activeTab === 'graph') {
      const graphMount = document.querySelector('#knowledge-graph-mount');
      if (graphMount) {
        try {
          const graphRes = await getKnowledgeGraph({
            ...(projectId ? { projectId } : {}),
            depth: 2,
            maxNodes: 50
          });
          insertRendered(graphMount, renderKnowledgeGraph(graphRes.data));
          bindKnowledgeGraphControls();
        } catch (err) {
          insertRendered(graphMount, `<p class="form-status status-error">Graph error: ${escapeHtml(err.message)}</p>`);
        }
      }
    }
  }

  function bindKnowledgeIndexControls(activeTab) {
    for (const btn of document.querySelectorAll('.knowledge-tab-btn')) {
      btn.addEventListener('click', (event) => {
        const tab = event.currentTarget.dataset.knTab;
        void loadKnowledge(tab);
      });
    }

    const createKnDialog = document.querySelector('#create-knowledge-dialog');
    const createKnForm = document.querySelector('#create-knowledge-form');
    const kindSelect = document.querySelector('#create-kn-kind');
    const scopeSelect = document.querySelector('#create-kn-scope');
    const projectRow = document.querySelector('#create-kn-project-row');
    const projectSelect = document.querySelector('#create-kn-project');
    const journalRow = document.querySelector('#create-kn-journal-row');

    kindSelect?.addEventListener('change', () => {
      if (journalRow) journalRow.hidden = kindSelect.value !== 'journal';
    });

    scopeSelect?.addEventListener('change', async () => {
      if (scopeSelect.value === 'project') {
        if (projectRow) projectRow.hidden = false;
        try {
          const prjRes = await api('/projects');
          const projects = prjRes.data?.projects ?? [];
          if (projectSelect) {
            insertRendered(projectSelect, projects.length
              ? projects.map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)}</option>`).join('')
              : '<option value="">No projects available (create one first)</option>');
          }
        } catch {
          /* ignore */
        }
      } else {
        if (projectRow) projectRow.hidden = true;
      }
    });

    document.querySelector('#open-create-knowledge-btn')?.addEventListener('click', () => {
      createKnForm?.reset();
      if (journalRow) journalRow.hidden = true;
      if (projectRow) projectRow.hidden = true;
      createKnDialog?.showModal();
      document.querySelector('#create-kn-title')?.focus();
    });

    document.querySelector('#cancel-create-knowledge')?.addEventListener('click', () => {
      createKnForm?.reset();
      createKnDialog?.close();
    });

    createKnForm?.addEventListener('submit', (event) => {
      event.preventDefault();
      const form = event.currentTarget;
      const values = new FormData(form);
      const kind = String(values.get('kind') ?? 'memory');
      const scope = String(values.get('scope') ?? 'owner');
      const projectId = scope === 'project' ? String(values.get('projectId') ?? '').trim() || undefined : undefined;
      const journalType = kind === 'journal' ? String(values.get('journalType') ?? 'engineering-log') : undefined;
      const title = String(values.get('title') ?? '').trim();
      const contentText = String(values.get('content') ?? '');
      const rawTags = String(values.get('tags') ?? '').trim();
      const tags = rawTags ? rawTags.split(',').map((t) => t.trim()).filter(Boolean) : [];

      void submitForm(form, 'Creating…', async () => {
        const res = await createKnowledgeItem({
          kind,
          scope,
          ...(projectId ? { projectId } : {}),
          title,
          content: contentText,
          ...(journalType ? { journalType } : {}),
          tags,
          expectedGeneration: 0
        });
        createKnDialog?.close();
        announce('Knowledge item created.');
        if (res.data?.id) {
          navigateTo(`/dashboard/knowledge/${encodeURIComponent(res.data.id)}`);
        } else {
          await loadKnowledge(activeTab);
        }
      }, async () => {});
    });
  }

  async function loadKnowledgeDetailView(id) {
    selectNavigation('knowledge');
    document.querySelector('#command-surface').hidden = true;
    const res = await getKnowledgeItem(id);
    const item = res.data;
    currentKnowledgeItem = item;
    setTitle(item.title, 'Knowledge item detail, Markdown editor, and relationship graph.');
    insertRendered(content, renderKnowledgeDetail(item));
    bindKnowledgeDetailControls(item);
  }

  function openKnowledgeConflict(baseItem, yoursContent, conflictData, invoker) {
    const dialog = document.querySelector('#knowledge-conflict-dialog');
    const baseGen = document.querySelector('#conflict-base-gen');
    if (baseGen) baseGen.textContent = String(baseItem.generation);
    const baseCont = document.querySelector('#conflict-base-content');
    if (baseCont) baseCont.textContent = baseItem.content;
    const currGen = document.querySelector('#conflict-current-gen');
    if (currGen) currGen.textContent = String(conflictData.currentGeneration ?? '?');
    const currCont = document.querySelector('#conflict-current-content');
    if (currCont) currCont.textContent = conflictData.currentContent ?? '(No content returned)';
    const yoursCont = document.querySelector('#conflict-yours-content');
    if (yoursCont) yoursCont.textContent = yoursContent;

    const copyBtn = document.querySelector('#copy-yours-conflict');
    const overwriteBtn = document.querySelector('#overwrite-current-conflict');
    const cancelBtn = document.querySelector('#cancel-knowledge-conflict');

    if (copyBtn) {
      copyBtn.onclick = async () => {
        await globalThis.navigator.clipboard.writeText(yoursContent);
        announce('Your unsaved draft was copied to clipboard.');
      };
    }

    if (overwriteBtn) {
      overwriteBtn.onclick = () => {
        const textarea = document.querySelector('#knowledge-editor-input');
        if (textarea) textarea.value = conflictData.currentContent ?? '';
        const preview = document.querySelector('#knowledge-preview-output');
        if (preview) insertRendered(preview, renderMarkdown(conflictData.currentContent ?? ''));
        const genEl = document.querySelector('#kn-current-generation');
        if (genEl) genEl.textContent = String(conflictData.currentGeneration ?? '');
        currentKnowledgeItem = { ...currentKnowledgeItem, generation: conflictData.currentGeneration, content: conflictData.currentContent };
        dialog.close();
        announce('Loaded server version.');
      };
    }

    if (cancelBtn) {
      cancelBtn.onclick = () => {
        dialog.close();
        invoker?.focus({ preventScroll: true });
      };
    }

    dialog.showModal();
    cancelBtn?.focus();
  }

  function bindKnowledgeDetailControls(item) {
    const textarea = document.querySelector('#knowledge-editor-input');
    const preview = document.querySelector('#knowledge-preview-output');
    const saveBtn = document.querySelector('#save-knowledge-btn');
    const editStatus = document.querySelector('#kn-edit-status');

    let debounceTimer;
    textarea?.addEventListener('input', () => {
      if (editStatus) editStatus.textContent = 'Unsaved changes';
      globalThis.clearTimeout(debounceTimer);
      debounceTimer = globalThis.setTimeout(() => {
        if (preview && textarea) insertRendered(preview, renderMarkdown(textarea.value));
      }, 200);
    });

    textarea?.addEventListener('keydown', (event) => {
      if ((event.ctrlKey || event.metaKey) && event.key === 's') {
        event.preventDefault();
        saveBtn?.click();
      }
    });

    saveBtn?.addEventListener('click', async () => {
      if (!textarea) return;
      const contentValue = textarea.value;
      const originalText = saveBtn.textContent;
      saveBtn.disabled = true;
      saveBtn.textContent = 'Saving…';
      try {
        const res = await updateKnowledgeItem(item.id, {
          content: contentValue,
          expectedGeneration: Number(item.generation)
        });
        announce('Knowledge item saved.');
        if (editStatus) editStatus.textContent = 'Saved';
        currentKnowledgeItem = res.data;
        await loadKnowledgeDetailView(item.id);
      } catch (err) {
        if (err.status === 409) {
          openKnowledgeConflict(item, contentValue, err.conflict ?? {}, saveBtn);
        } else {
          showError(err);
        }
      } finally {
        saveBtn.disabled = false;
        saveBtn.textContent = originalText;
      }
    });

    document.querySelector('#delete-knowledge-btn')?.addEventListener('click', (event) => {
      const btn = event.currentTarget;
      const gen = Number(btn.dataset.generation ?? item.generation);
      confirmAction({
        title: 'Delete knowledge item?',
        description: `Permanently delete "${item.title}"?`,
        target: item.id,
        label: 'Delete item',
        pendingLabel: 'Deleting…',
        action: async () => {
          await deleteKnowledgeItem(item.id, gen);
          announce('Knowledge item deleted.');
          navigateTo('/dashboard/knowledge');
        }
      }, btn);
    });
  }

  function bindKnowledgeGraphControls() {
    let zoomLevel = 1;
    const svg = document.querySelector('.knowledge-graph-svg');
    document.querySelector('#graph-zoom-in')?.addEventListener('click', () => {
      zoomLevel = Math.min(zoomLevel * 1.25, 3);
      if (svg) svg.style.transform = `scale(${zoomLevel})`;
    });
    document.querySelector('#graph-zoom-out')?.addEventListener('click', () => {
      zoomLevel = Math.max(zoomLevel / 1.25, 0.5);
      if (svg) svg.style.transform = `scale(${zoomLevel})`;
    });
    document.querySelector('#graph-reset')?.addEventListener('click', () => {
      zoomLevel = 1;
      if (svg) svg.style.transform = 'none';
    });
    for (const nodeGroup of document.querySelectorAll('.graph-node-group')) {
      nodeGroup.addEventListener('click', (event) => {
        const id = event.currentTarget.dataset.nodeId;
        if (id) navigateTo(`/dashboard/knowledge/${encodeURIComponent(id)}`);
      });
      nodeGroup.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          const id = event.currentTarget.dataset.nodeId;
          if (id) navigateTo(`/dashboard/knowledge/${encodeURIComponent(id)}`);
        }
      });
    }
  }
  let workspaceDrawerController;
  let suppressWorkspaceDrawerHistory = false;
  function bindWorkspaceDrawerLinks() {
    for (const link of content.querySelectorAll('a[href^="/dashboard/workspaces/"]')) link.addEventListener('click', async (event) => {
      if (!matchMedia('(min-width: 48rem)').matches) return;
      event.preventDefault(); const trigger = event.currentTarget;
      const returnPath = `${location.pathname}${location.search}${location.hash}`;
      try {
        const modal = !matchMedia('(min-width: 73.75rem)').matches;
        const { id, item, heading } = await renderWorkspaceDrawer({ trigger, detail, content, fetchWorkspace: workspace, modal });
        document.querySelector('.app-shell').classList.add('has-detail'); history.pushState({ drawer: id, returnPath }, '', trigger.href); bindClose(item); invalidatePalette();
        if (modal) {
          const controller = createModalController({
            panel: detail, backgrounds: [main, sidebar], trigger, initialFocus: () => heading,
            onClose: () => {
              document.querySelector('.app-shell').classList.remove('has-detail');
              workspaceDrawerController = undefined;
              if (!suppressWorkspaceDrawerHistory) history.back();
            }
          });
          workspaceDrawerController = controller;
          detail.querySelector('#close-detail').addEventListener('click', controller.close); controller.open();
        } else { detail.hidden = false; heading.focus({ preventScroll: true }); }
      } catch (error) { showError(error); }
    });
  }
  /*
   * Webhook automations. Each section is its own path so a tab is linkable, and a run
   * detail keeps the Runs tab current. A 403 or 503 from any read turns the page into
   * its permission-denied or disabled state instead of the generic load failure.
   */
  const automationArray = (value) => (Array.isArray(value) ? value : []);
  let automationPage = { connections: [], rules: [], profiles: [] };
  async function loadAutomations(workflowId) {
    selectNavigation('automations');
    document.querySelector('#command-surface').hidden = true;
    const section = workflowId ? 'runs' : automationSectionForPath(location.pathname);
    if (!section) throw Object.assign(new Error('Dashboard page not found.'), { status: 404 });
    insertRendered(document.querySelector('#context-nav'), renderAutomationTabs(section));
    insertRendered(content, renderAutomationLoading());
    try {
      if (workflowId) await loadAutomationRunDetail(workflowId);
      else if (section === 'rules') await loadAutomationRules();
      else if (section === 'connections') await loadAutomationConnections();
      else if (section === 'deliveries') await loadAutomationDeliveries();
      else if (section === 'metrics') await loadAutomationMetrics();
      else await loadAutomationRuns();
    } catch (error) {
      const state = automationBlockedState(error);
      if (!state) throw error;
      setPageActions('');
      insertRendered(content, renderAutomationBlocked(state));
      content.querySelector('[data-automation-retry]')?.addEventListener('click', () => { void load(); });
    }
  }
  /** Applies a filter form as query parameters on the section's own path. */
  function bindAutomationFilter(selector, route) {
    content.querySelector(selector)?.addEventListener('submit', (event) => {
      event.preventDefault();
      const query = new URLSearchParams();
      for (const [key, value] of new FormData(event.currentTarget)) if (value) query.set(key, String(value));
      const search = query.toString();
      navigateTo(`${route}${search ? `?${search}` : ''}`);
    });
  }
  /** Shows a client-side field error in the form's live status line and moves focus to the field. */
  function reportAutomationFieldErrors(form, errors) {
    for (const field of form.querySelectorAll('[aria-invalid]')) field.removeAttribute('aria-invalid');
    const [name, message] = Object.entries(errors)[0] ?? [];
    if (!name) return false;
    const status = form.querySelector('.form-status');
    if (status) status.textContent = message;
    const field = form.querySelector(`[name="${name}"]`);
    field?.setAttribute('aria-invalid', 'true');
    field?.focus?.();
    return true;
  }
  async function loadAutomationRuns() {
    const parameters = new URLSearchParams(location.search);
    const requestedState = parameters.get('state') ?? '';
    const requestedRule = parameters.get('ruleId') ?? '';
    const requestedPublish = parameters.get('publishState') ?? '';
    const filters = {
      state: AUTOMATION_WORKFLOW_STATES.includes(requestedState) ? requestedState : '',
      ruleId: /^arl_[a-f0-9]{32}$/.test(requestedRule) ? requestedRule : '',
      publishState: AUTOMATION_PUBLISH_STATES.includes(requestedPublish) ? requestedPublish : ''
    };
    const [workflowsResult, rulesResult] = await Promise.all([listAutomationWorkflows({ ...filters, limit: 100 }), listAutomationRules()]);
    insertRendered(content, renderAutomationRuns({ workflows: automationArray(workflowsResult.data?.workflows), rules: automationArray(rulesResult.data?.rules), filters }));
    setPageActions(renderSecondaryAction({ id: 'refresh-automation-runs', label: 'Refresh' }));
    document.querySelector('#refresh-automation-runs')?.addEventListener('click', () => { void load().then(() => announce('Automation runs refreshed.')); });
    bindAutomationFilter('#automation-runs-filter', '/dashboard/automations');
  }
  /**
   * Receipts arrive newest first, one page at a time. "Show older actions" reads the next page and
   * keeps the receipts already shown above it.
   */
  async function loadAutomationRunDetail(workflowId, earlier = { actions: [], cursor: undefined }) {
    const [detailResult, rulesResult] = await Promise.all([getAutomationWorkflow(workflowId, { actionsCursor: earlier.cursor }), listAutomationRules().catch(() => undefined)]);
    const { workflow, result, transitions, actions, actionsCursor } = detailResult.data ?? {};
    if (!workflow) throw Object.assign(new Error('This automation run was not found.'), { status: 404 });
    const rule = automationArray(rulesResult?.data?.rules).find((entry) => entry.id === workflow.ruleId);
    const shown = [...earlier.actions, ...automationArray(actions)];
    setTitle(automationResourceText(workflow), 'Automation run: state, transitions, and the agent result.');
    insertRendered(content, renderAutomationRunDetail({ workflow, result, transitions, ruleName: rule?.name, actions: shown, actionsCursor }));
    content.querySelector('[data-automation-older-actions]')?.addEventListener('click', (event) => {
      event.currentTarget.disabled = true;
      void loadAutomationRunDetail(workflowId, { actions: shown, cursor: event.currentTarget.dataset.automationOlderActions })
        .then(() => {
          announce('Older actions loaded.');
          (content.querySelector('[data-automation-older-actions]') ?? content.querySelector('#automation-coding-heading'))?.focus?.();
        })
        .catch(showError);
    });
    content.querySelector('[data-automation-cancel]')?.addEventListener('click', (event) => confirmAction({
      title: 'Cancel this run?',
      description: 'The run stops and ends as cancelled. A cancelled run is not retried.',
      target: `${automationResourceText(workflow)} · ${workflow.id}`,
      label: 'Cancel run',
      pendingLabel: 'Cancelling…',
      action: async () => {
        await cancelAutomationWorkflow(workflow.id);
        announce('Automation run cancelled.');
        await load();
      }
    }, event.currentTarget));
  }
  async function loadAutomationRules() {
    // Profiles only fill the picker: a failed profile read must not hide the rules.
    const [connectionsResult, rulesResult, profilesResult] = await Promise.all([listAutomationConnections(), listAutomationRules(), listModelProfiles().catch(() => undefined)]);
    automationPage = {
      connections: automationArray(connectionsResult.data?.connections),
      rules: automationArray(rulesResult.data?.rules),
      profiles: automationArray(profilesResult?.data?.profiles)
    };
    insertRendered(content, renderAutomationRules(automationPage));
    setPageActions(renderPrimaryAction({ id: 'open-automation-rule', label: 'New rule', disabled: automationPage.connections.length === 0 }));
    document.querySelector('#open-automation-rule')?.addEventListener('click', (event) => openAutomationRuleDialog(undefined, event.currentTarget));
    const ruleFor = (id) => automationPage.rules.find((rule) => rule.id === id);
    for (const button of content.querySelectorAll('[data-automation-rule-edit]')) button.addEventListener('click', (event) => {
      const rule = ruleFor(event.currentTarget.dataset.automationRuleEdit);
      if (rule) openAutomationRuleDialog(rule, event.currentTarget);
    });
    for (const button of content.querySelectorAll('[data-automation-rule-test]')) button.addEventListener('click', (event) => {
      const rule = ruleFor(event.currentTarget.dataset.automationRuleTest);
      if (rule) openAutomationPreviewDialog(rule, event.currentTarget);
    });
    for (const button of content.querySelectorAll('[data-automation-rule-toggle]')) button.addEventListener('click', async (event) => {
      const target = event.currentTarget;
      const enabled = target.dataset.nextEnabled === 'true';
      target.disabled = true;
      try {
        await updateAutomationRule(target.dataset.automationRuleToggle, { expectedGeneration: Number(target.dataset.generation), enabled });
        announce(enabled ? 'Rule enabled.' : 'Rule disabled.');
        await loadAutomationRules();
      } catch (error) { showError(error); target.disabled = false; }
    });
    for (const button of content.querySelectorAll('[data-automation-rule-delete]')) button.addEventListener('click', (event) => confirmAction({
      title: 'Delete rule?',
      description: 'Deliveries stop matching this rule. Runs it already started keep their history until retention purges them.',
      target: button.dataset.ruleName ?? button.dataset.automationRuleDelete,
      label: 'Delete rule',
      pendingLabel: 'Deleting…',
      action: async () => {
        await deleteAutomationRule(button.dataset.automationRuleDelete, Number(button.dataset.generation));
        announce('Rule deleted.');
        await loadAutomationRules();
      }
    }, event.currentTarget));
  }
  /** Renders a per-open dialog into the page's host, so every open starts from the saved values. */
  function openAutomationDialog(markup, invoker) {
    const host = content.querySelector('#automation-dialog-host');
    if (!host) return undefined;
    insertRendered(host, markup);
    const dialog = host.querySelector('dialog');
    dialog.addEventListener('close', () => {
      insertRendered(host, '');
      invoker?.focus?.({ preventScroll: true });
    });
    dialog.showModal();
    dialog.querySelector('input:not([type="hidden"]), select, textarea')?.focus();
    return dialog;
  }
  function openAutomationRuleDialog(rule, invoker) {
    const dialog = openAutomationDialog(renderAutomationRuleDialog({ rule, ...automationPage }), invoker);
    const form = dialog?.querySelector('#automation-rule-form');
    const matchHost = form?.querySelector('#automation-rule-match');
    const connectionSelect = form?.querySelector('#automation-rule-connection');
    // The connection fixes the provider: a new rule's match fields follow the chosen connection.
    if (!rule) connectionSelect?.addEventListener('change', () => {
      const provider = connectionSelect.selectedOptions[0]?.dataset.provider ?? 'github';
      if (!matchHost || matchHost.dataset.provider === provider) return;
      matchHost.dataset.provider = provider;
      insertRendered(matchHost, renderAutomationRuleMatchFields(provider));
    });
    form?.addEventListener('submit', (event) => {
      event.preventDefault();
      const values = new FormData(form);
      // A disabled select is not submitted, so an edit supplies the rule's own connection.
      if (rule) values.set('connectionId', rule.connectionId);
      const provider = rule ? automationMatchProvider(rule.match) : (matchHost?.dataset.provider ?? 'github');
      const { errors, body } = automationRuleInput(values, provider);
      if (reportAutomationFieldErrors(form, errors)) return;
      const action = rule ? () => updateAutomationRule(rule.id, automationRuleUpdateInput(rule, body)) : () => createAutomationRule(body);
      void submitForm(form, 'Saving…', action, async () => {
        dialog.close();
        announce(rule ? 'Rule saved.' : 'Rule created.');
        await loadAutomationRules();
      });
    });
  }
  function openAutomationPreviewDialog(rule, invoker) {
    const provider = automationMatchProvider(rule.match);
    const dialog = openAutomationDialog(renderAutomationPreviewDialog(rule, provider), invoker);
    const form = dialog?.querySelector('#automation-preview-form');
    form?.addEventListener('submit', (event) => {
      event.preventDefault();
      const { errors, sample } = automationPreviewSample(new FormData(form), provider);
      if (reportAutomationFieldErrors(form, errors)) return;
      const resultRegion = form.querySelector('#automation-preview-result');
      insertRendered(resultRegion, '');
      let preview;
      void submitForm(form, 'Testing…', async () => { preview = (await previewAutomationRule(rule.id, sample)).data; }, async () => {
        insertRendered(resultRegion, renderAutomationPreviewResult(preview));
      });
    });
  }
  /**
   * `rerender` marks a refresh after a mutation: the first render's shared wiring (dialog
   * dismissal, copy chips) ran in `performLoad`, so a re-render wires its own.
   */
  async function loadAutomationConnections(reveal, rerender = Boolean(reveal)) {
    // Health only annotates the cards: a failed health read must not hide the connections.
    const [result, healthResult] = await Promise.all([listAutomationConnections(), getAutomationHealth().catch(() => undefined)]);
    const connections = automationArray(result.data?.connections);
    const health = Array.isArray(healthResult?.data?.health) ? healthResult.data.health : null;
    const panel = reveal ? renderAutomationSecretPanel({ connection: reveal.connection, origin: location.origin, rotated: reveal.rotated }) : '';
    insertRendered(content, `${panel}${renderAutomationConnections({ connections, origin: location.origin, health })}`);
    setPageActions(renderPrimaryAction({ id: 'open-automation-connection', label: 'New connection', dialogId: 'automation-connection-dialog' }));
    if (rerender) { bindDialogDismissal(content); bindCopyAffordances(content); }
    if (reveal) {
      const panelElement = content.querySelector('#automation-secret-panel');
      bindAutomationSecretReveal({
        secret: reveal.secret,
        secretField: panelElement.querySelector('#automation-webhook-secret'),
        urlField: panelElement.querySelector('#automation-webhook-url'),
        copySecretButton: panelElement.querySelector('#copy-automation-webhook-secret'),
        copyUrlButton: panelElement.querySelector('#copy-automation-webhook-url'),
        dismissButton: panelElement.querySelector('#dismiss-automation-secret'),
        status: panelElement.querySelector('#automation-secret-status'),
        clipboard: globalThis.navigator.clipboard,
        onDismiss: () => {
          panelElement.remove();
          announce('Signing secret cleared from the page.');
          document.querySelector('#open-automation-connection')?.focus({ preventScroll: true });
        }
      });
      // A confirm dialog may still be closing; focus the panel once it has.
      globalThis.setTimeout(() => panelElement.focus({ preventScroll: false }), 0);
    }
    const form = content.querySelector('#automation-connection-form');
    const providerSelect = form?.querySelector('#automation-connection-provider');
    // Only the chosen provider's fieldset is shown and enabled, so hidden fields never submit.
    const showProviderFields = () => {
      for (const fieldset of form.querySelectorAll('[data-automation-provider-fields]')) {
        const active = fieldset.dataset.automationProviderFields === providerSelect.value;
        fieldset.hidden = !active;
        fieldset.disabled = !active;
      }
    };
    if (providerSelect) { providerSelect.addEventListener('change', showProviderFields); showProviderFields(); }
    form?.addEventListener('submit', (event) => {
      event.preventDefault();
      const { errors, body } = automationConnectionInput(new FormData(form));
      if (reportAutomationFieldErrors(form, errors)) return;
      // Credentials are write-only: they leave the form as soon as they are sent.
      resetWriteOnlyFields(form);
      let created;
      void submitForm(form, 'Creating…', async () => {
        created = (await createAutomationConnection(body)).data;
        if (!created?.connection || typeof created.secret !== 'string' || !created.secret) {
          throw new Error('The connection was created but its signing secret was unavailable. Rotate the secret to get a new one.');
        }
      }, async () => {
        form.closest('dialog')?.close();
        const next = { connection: created.connection, secret: created.secret, rotated: false };
        created = undefined;
        await loadAutomationConnections(next);
        announce('Connection created. Copy the signing secret now; it is shown once.');
      });
    });
    for (const button of content.querySelectorAll('[data-automation-connection-toggle]')) button.addEventListener('click', async (event) => {
      const target = event.currentTarget;
      const enabled = target.dataset.nextEnabled === 'true';
      target.disabled = true;
      try {
        await updateAutomationConnection(target.dataset.automationConnectionToggle, { expectedGeneration: Number(target.dataset.generation), enabled });
        announce(enabled ? 'Connection enabled.' : 'Connection disabled. Its deliveries are refused until it is enabled again.');
        await loadAutomationConnections(undefined, true);
      } catch (error) { showError(error); target.disabled = false; }
    });
    for (const button of content.querySelectorAll('[data-automation-connection-rotate]')) button.addEventListener('click', (event) => confirmAction({
      title: 'Rotate signing secret?',
      description: 'The current secret stops verifying deliveries immediately. The new secret is shown once; update the provider\'s webhook with it.',
      target: button.dataset.connectionName ?? button.dataset.automationConnectionRotate,
      label: 'Rotate secret',
      pendingLabel: 'Rotating…',
      action: async () => {
        const rotated = (await rotateAutomationConnectionSecret(button.dataset.automationConnectionRotate, Number(button.dataset.generation))).data;
        if (!rotated?.connection || typeof rotated.secret !== 'string' || !rotated.secret) throw new Error('The new signing secret was unavailable. Rotate the secret again.');
        await loadAutomationConnections({ connection: rotated.connection, secret: rotated.secret, rotated: true });
        announce('Signing secret rotated. Copy the new secret now; it is shown once.');
      }
    }, event.currentTarget));
    for (const button of content.querySelectorAll('[data-automation-credentials-edit]')) button.addEventListener('click', (event) => {
      const provider = button.dataset.provider;
      const id = button.dataset.automationCredentialsEdit;
      const generation = Number(button.dataset.generation);
      const dialog = openAutomationDialog(renderAutomationCredentialsDialog({ provider, name: button.dataset.connectionName }), event.currentTarget);
      const credentialsForm = dialog?.querySelector('#automation-credentials-form');
      credentialsForm?.addEventListener('submit', (submitEvent) => {
        submitEvent.preventDefault();
        const { errors, body } = automationCredentialsInput(new FormData(credentialsForm), provider);
        if (reportAutomationFieldErrors(credentialsForm, errors)) return;
        // Credentials are write-only: they leave the form as soon as they are sent.
        resetWriteOnlyFields(credentialsForm);
        void submitForm(credentialsForm, 'Saving…', () => updateAutomationConnection(id, { expectedGeneration: generation, ...body }), async () => {
          dialog.close();
          announce('Outbound credentials saved. They are not shown again.');
          await loadAutomationConnections(undefined, true);
        });
      });
    });
    for (const button of content.querySelectorAll('[data-automation-credentials-clear]')) button.addEventListener('click', (event) => confirmAction({
      title: 'Clear outbound credentials?',
      description: 'The stored credential is removed. Runs keep completing but stop posting their answer back until a new credential is saved.',
      target: button.dataset.connectionName ?? button.dataset.automationCredentialsClear,
      label: 'Clear credentials',
      pendingLabel: 'Clearing…',
      action: async () => {
        await updateAutomationConnection(button.dataset.automationCredentialsClear, { expectedGeneration: Number(button.dataset.generation), clearOutbound: true });
        announce('Outbound credentials cleared.');
        await loadAutomationConnections(undefined, true);
      }
    }, event.currentTarget));
    for (const button of content.querySelectorAll('[data-automation-connection-delete]')) button.addEventListener('click', (event) => confirmAction({
      title: 'Delete connection?',
      description: 'Its webhook URL stops accepting deliveries and its rules stop matching. This cannot be undone.',
      target: button.dataset.connectionName ?? button.dataset.automationConnectionDelete,
      label: 'Delete connection',
      pendingLabel: 'Deleting…',
      action: async () => {
        await deleteAutomationConnection(button.dataset.automationConnectionDelete, Number(button.dataset.generation));
        announce('Connection deleted.');
        await loadAutomationConnections(undefined, true);
      }
    }, event.currentTarget));
  }
  async function loadAutomationDeliveries() {
    const parameters = new URLSearchParams(location.search);
    const requested = parameters.get('connectionId') ?? '';
    const requestedState = parameters.get('state') ?? '';
    const filters = {
      connectionId: /^whc_[a-f0-9]{32}$/.test(requested) ? requested : '',
      state: AUTOMATION_DELIVERY_STATES.includes(requestedState) ? requestedState : ''
    };
    const [deliveriesResult, connectionsResult] = await Promise.all([listAutomationDeliveries({ ...filters, limit: 100 }), listAutomationConnections()]);
    insertRendered(content, renderAutomationDeliveries({ deliveries: automationArray(deliveriesResult.data?.deliveries), connections: automationArray(connectionsResult.data?.connections), filters }));
    bindAutomationFilter('#automation-deliveries-filter', '/dashboard/automations/deliveries');
    for (const button of content.querySelectorAll('[data-automation-delivery-replay]')) button.addEventListener('click', (event) => confirmAction({
      title: 'Replay this delivery?',
      description: 'Its stored event is matched against the enabled rules as they are now, and any match starts a run. Rules that already ran for this delivery, rules in cooldown and resources with an active run are skipped.',
      target: button.dataset.automationDeliveryReplay,
      label: 'Replay delivery',
      pendingLabel: 'Replaying…',
      action: async () => {
        const replayed = (await replayAutomationDelivery(button.dataset.automationDeliveryReplay, button.dataset.state)).data;
        const count = automationArray(replayed?.workflowIds).length;
        announce(count ? `Delivery replayed. ${count} run${count === 1 ? '' : 's'} started.` : `Delivery replayed. No run started (${replayed?.outcome ?? 'no match'}).`);
        await load();
      }
    }, event.currentTarget));
  }
  async function loadAutomationMetrics() {
    const requested = Number(new URLSearchParams(location.search).get('windowDays'));
    const windowDays = AUTOMATION_METRICS_WINDOWS.includes(requested) ? requested : 7;
    let metrics;
    let error;
    try {
      metrics = (await getAutomationMetrics(windowDays)).data;
    } catch (caught) {
      // Disabled and denied states own the whole page; any other failure stays in place.
      if (automationBlockedState(caught)) throw caught;
      error = caught;
    }
    insertRendered(content, renderAutomationMetrics({ metrics, windowDays, error }));
    setPageActions(renderSecondaryAction({ id: 'refresh-automation-metrics', label: 'Refresh' }));
    document.querySelector('#refresh-automation-metrics')?.addEventListener('click', () => { void load().then(() => announce('Automation metrics refreshed.')); });
    content.querySelector('[data-automation-retry]')?.addEventListener('click', () => { void load(); });
    bindAutomationFilter('#automation-metrics-filter', '/dashboard/automations/metrics');
  }
  let currentMcpServers = [];
  let currentMcpServer;
  let currentMcpOAuth;
  let currentMcpTools = [];
  let currentMcpTraces = [];
  let currentMcpLogCursor;
  let currentMcpGateway;
  let currentMcpTab = 'overview';
  function mcpServerEndpoint(server) {
    const raw = typeof server?.endpoint === 'string' ? server.endpoint : '';
    try {
      const url = new URL(raw);
      url.username = '';
      url.password = '';
      url.search = '';
      url.hash = '';
      return url.toString();
    } catch { return raw; }
  }
  async function loadMcpServers() {
    selectNavigation('mcp-servers');
    document.querySelector('#command-surface').hidden = true;
    setBusy(true);
    try {
      // The gateway card is secondary: like the detail view, a failed endpoint read
      // must not hide the registered servers.
      const [serversResult, gatewayResult] = await Promise.all([listMcpServers(), getMcpGatewayEndpoint().catch(() => undefined)]);
      currentMcpServers = Array.isArray(serversResult.data?.servers) ? serversResult.data.servers : [];
      currentMcpGateway = gatewayResult?.data;
      insertRendered(content, renderMcpServersIndex({ servers: currentMcpServers, gateway: currentMcpGateway }));
      setPageActions(renderMcpActions());
      bindMcpServersControls();
    } finally { setBusy(false); }
  }
  async function loadMcpServerDetail(serverId, tab = 'overview') {
    selectNavigation('mcp-servers');
    document.querySelector('#command-surface').hidden = true;
    currentMcpTab = tab;
    setBusy(true);
    try {
      const [serverResult, logsResult, gatewayResult] = await Promise.all([
        getMcpServer(serverId),
        tab === 'logs' ? listMcpServerLogs(serverId) : Promise.resolve(undefined),
        getMcpGatewayEndpoint().catch(() => undefined)
      ]);
      currentMcpServer = serverResult.data?.server ?? serverResult.data;
      currentMcpTools = Array.isArray(serverResult.data?.tools) ? serverResult.data.tools : [];
      currentMcpGateway = gatewayResult?.data;
      currentMcpOAuth = currentMcpServer?.oauth ? (await getMcpServerOAuth(serverId).catch(() => undefined))?.data?.status : undefined;
      if (currentMcpServer?.name) setTitle(currentMcpServer.name, 'MCP server detail, tools, permissions, and gateway logs.');
      currentMcpTraces = Array.isArray(logsResult?.data?.traces) ? logsResult.data.traces : [];
      currentMcpLogCursor = logsResult?.cursor;
      insertRendered(content, renderMcpServerDetail(currentMcpServer, currentMcpTools, currentMcpTraces, tab, currentMcpLogCursor, currentMcpGateway, currentMcpOAuth));
      bindMcpServersControls();
      reportMcpOAuthOutcome();
    } finally { setBusy(false); }
  }
  function reportMcpOAuthOutcome() {
    const params = new URLSearchParams(location.search);
    const outcome = params.get('oauth');
    if (!outcome) return;
    history.replaceState(null, '', location.pathname);
    if (outcome === 'connected') announce('OAuth connected.');
    else announce(`OAuth connection failed: ${String(params.get('reason') ?? 'error').replace(/[^a-z_]/g, '').replaceAll('_', ' ') || 'error'}.`);
  }
  function mcpHeaderRow(header = {}, secrets = []) {
    const node = document.createElement('div');
    node.className = 'form-row mcp-header-row';
    const name = document.createElement('label');
    name.textContent = 'Header name';
    const nameInput = document.createElement('input');
    nameInput.name = 'headerName';
    nameInput.maxLength = 64;
    nameInput.autocomplete = 'off';
    nameInput.spellcheck = false;
    nameInput.placeholder = 'authorization';
    nameInput.value = header.name ?? '';
    name.appendChild(nameInput);
    const mode = document.createElement('label');
    mode.textContent = 'Value mode';
    const modeSelect = document.createElement('select');
    modeSelect.name = 'headerMode';
    for (const [value, label] of [['literal', 'Literal value'], ['secret', 'Secret reference']]) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = label;
      modeSelect.appendChild(option);
    }
    modeSelect.value = header.kind === 'secret' ? 'secret' : 'literal';
    mode.appendChild(modeSelect);
    const value = document.createElement('label');
    value.textContent = 'Header value';
    const valueInput = document.createElement('input');
    valueInput.name = 'headerValue';
    valueInput.maxLength = 2048;
    valueInput.autocomplete = 'off';
    valueInput.spellcheck = false;
    valueInput.value = header.kind === 'secret' ? '' : (header.value ?? '');
    value.appendChild(valueInput);
    const reference = document.createElement('label');
    reference.textContent = 'Secret reference';
    const secretSelect = document.createElement('select');
    secretSelect.name = 'headerSecretRef';
    const blank = document.createElement('option');
    blank.value = '';
    blank.textContent = 'Select a global secret';
    secretSelect.appendChild(blank);
    for (const secret of secrets) {
      const option = document.createElement('option');
      option.value = secret.name;
      option.textContent = secret.name;
      secretSelect.appendChild(option);
    }
    // A saved reference whose secret is not in the listed page stays selectable, so
    // saving an unrelated edit cannot silently drop the header's credential.
    if (header.secretRef && !secrets.some((secret) => secret.name === header.secretRef)) {
      const saved = document.createElement('option');
      saved.value = header.secretRef;
      saved.textContent = header.secretRef;
      secretSelect.appendChild(saved);
    }
    if (header.secretRef) secretSelect.value = header.secretRef;
    reference.appendChild(secretSelect);
    node.append(name, mode, value, reference);
    const applyMode = () => {
      const secretMode = modeSelect.value === 'secret';
      // The whole field hides, label included, so no caption is left without its control.
      value.hidden = secretMode;
      reference.hidden = !secretMode;
      if (secretMode) valueInput.value = '';
    };
    modeSelect.addEventListener('change', applyMode);
    applyMode();
    return node;
  }
  function openMcpDialog(server, secrets) {
    const dialog = document.querySelector('#mcp-server-dialog');
    const form = document.querySelector('#mcp-server-form');
    if (!dialog || !form) return;
    form.reset();
    document.querySelector('#mcp-server-title').textContent = server ? 'Edit MCP server' : 'Add MCP server';
    document.querySelector('#submit-mcp-server').textContent = server ? 'Save server' : 'Create server';
    form.elements.serverId.value = server?.id ?? '';
    form.elements.expectedGeneration.value = String(server?.generation ?? 0);
    form.elements.name.value = server?.name ?? '';
    form.elements.description.value = server?.description ?? '';
    form.elements.transport.value = server?.transport ?? 'streamable-http';
    form.elements.endpoint.value = server ? mcpServerEndpoint(server) : '';
    form.elements.enabled.checked = server ? server.enabled !== false : true;
    // The strict update schema has no `enabled`, so a changed state goes through its own lane after
    // the update. Remember what the dialog opened with to decide whether that call is needed.
    form.dataset.initialEnabled = String(form.elements.enabled.checked);
    const oauthSecret = form.elements.oauthClientSecretRef;
    oauthSecret.replaceChildren(mcpOption('None (public client)', ''));
    for (const name of new Set([...secrets.map((secret) => secret.name), ...(server?.oauth?.clientSecretRef ? [server.oauth.clientSecretRef] : [])])) oauthSecret.appendChild(mcpOption(name, name));
    form.elements.oauthEnabled.checked = Boolean(server?.oauth);
    form.elements.oauthScopes.value = server?.oauth?.scopes ?? '';
    form.elements.oauthClientId.value = server?.oauth?.clientId ?? '';
    oauthSecret.value = server?.oauth?.clientSecretRef ?? '';
    syncMcpOAuthFields(form);
    const rows = document.querySelector('#mcp-header-rows');
    rows.replaceChildren();
    for (const header of (Array.isArray(server?.headers) ? server.headers : [])) rows.appendChild(mcpHeaderRow(header, secrets));
    document.querySelector('#mcp-dialog-status').textContent = '';
    dialog.showModal();
    form.elements.name.focus();
  }
  function mcpOption(label, value) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    return option;
  }
  function syncMcpOAuthFields(form) {
    const enabled = form.elements.oauthEnabled.checked;
    document.querySelector('#mcp-oauth-fields').hidden = !enabled;
    if (enabled) form.elements.transport.value = 'streamable-http';
  }
  function mcpOAuthFromForm(form) {
    if (!form.elements.oauthEnabled.checked) return null;
    const scopes = form.elements.oauthScopes.value.trim();
    const clientId = form.elements.oauthClientId.value.trim();
    const clientSecretRef = form.elements.oauthClientSecretRef.value;
    return { ...(scopes ? { scopes } : {}), ...(clientId ? { clientId } : {}), ...(clientSecretRef ? { clientSecretRef } : {}) };
  }
  function mcpHeadersFromForm(form) {
    const headers = [];
    for (const row of form.querySelectorAll('.mcp-header-row')) {
      const headerName = String(row.querySelector('[name="headerName"]')?.value ?? '').trim();
      if (!headerName) continue;
      const mode = row.querySelector('[name="headerMode"]')?.value;
      if (mode === 'secret') {
        const secretRef = String(row.querySelector('[name="headerSecretRef"]')?.value ?? '');
        if (!secretRef) continue;
        headers.push({ name: headerName, value: { secretRef } });
      } else {
        headers.push({ name: headerName, value: String(row.querySelector('[name="headerValue"]')?.value ?? '') });
      }
    }
    return headers;
  }
  function reloadMcp(tab = currentMcpTab) {
    const match = location.pathname.match(/^\/dashboard\/mcp-servers\/(mcps_[A-Za-z0-9_-]{20,80})$/);
    return match ? loadMcpServerDetail(match[1], tab) : loadMcpServers();
  }
  function bindMcpServersControls() {
    let secrets = [];
    document.querySelector('[data-mcp-add]')?.addEventListener('click', (event) => {
      const invoker = event.currentTarget;
      void listGlobalSecrets().then((result) => {
        secrets = Array.isArray(result.data?.secrets) ? result.data.secrets : [];
        openMcpDialog(undefined, secrets);
      }).catch((error) => showError(error)).finally(() => invoker.focus?.({ preventScroll: true }));
    });
    document.querySelector('#mcp-server-dialog')?.addEventListener('close', () => {
      document.querySelector('#mcp-dialog-status').textContent = '';
    });
    document.querySelector('[data-mcp-add-header]')?.addEventListener('click', () => {
      document.querySelector('#mcp-header-rows')?.appendChild(mcpHeaderRow({}, secrets));
    });
    document.querySelector('[data-mcp-dialog-test]')?.addEventListener('click', async (event) => {
      const button = event.currentTarget;
      const form = document.querySelector('#mcp-server-form');
      const status = document.querySelector('#mcp-dialog-status');
      const serverId = form?.elements.serverId.value;
      if (!serverId) { status.textContent = 'Save this server before testing the connection.'; return; }
      button.disabled = true;
      status.textContent = 'Testing connection…';
      try {
        const result = await testMcpServer(serverId);
        const data = result.data ?? {};
        status.textContent = data.status === 'connected'
          ? `Connected — ${data.toolCount ?? 0} tools discovered.`
          : `Connection failed: ${data.error ?? 'the server did not connect.'}`;
      } catch (error) { status.textContent = error.message; }
      finally { button.disabled = false; }
    });
    document.querySelector('[name="oauthEnabled"]')?.addEventListener('change', (event) => syncMcpOAuthFields(event.currentTarget.form));
    document.querySelector('[name="transport"]')?.addEventListener('change', (event) => {
      const form = event.currentTarget.form;
      if (event.currentTarget.value !== 'streamable-http' && form.elements.oauthEnabled.checked) {
        form.elements.oauthEnabled.checked = false;
        syncMcpOAuthFields(form);
      }
    });
    document.querySelector('[data-mcp-oauth-connect]')?.addEventListener('click', async (event) => {
      const button = event.currentTarget;
      button.disabled = true;
      try {
        const result = await startMcpServerOAuth(button.dataset.mcpOauthConnect);
        const target = new URL(result.data.authorizationUrl);
        if (target.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(target.hostname)) throw new Error('The authorization server returned an unsafe URL.');
        location.assign(target.toString());
      } catch (error) { showError(error); button.disabled = false; }
    });
    document.querySelector('[data-mcp-oauth-disconnect]')?.addEventListener('click', async (event) => {
      const button = event.currentTarget;
      button.disabled = true;
      try {
        await disconnectMcpServerOAuth(button.dataset.mcpOauthDisconnect);
        announce('OAuth disconnected.');
        await reloadMcp();
      } catch (error) { showError(error); button.disabled = false; }
    });
    document.querySelector('#mcp-server-form')?.addEventListener('submit', (event) => {
      event.preventDefault();
      const form = event.currentTarget;
      if (form.elements.name.value.trim() && !/^[a-z0-9][a-z0-9-]{0,62}$/.test(form.elements.name.value.trim())) {
        document.querySelector('#mcp-dialog-status').textContent = 'Server names are 1-63 lowercase letters, numbers, or hyphens.';
        form.elements.name.focus();
        return;
      }
      const serverId = form.elements.serverId.value;
      const editing = Boolean(serverId);
      const enabled = form.elements.enabled.checked;
      const expectedGeneration = Number(form.elements.expectedGeneration.value);
      const payload = mcpServerFormInput({
        name: form.elements.name.value,
        description: form.elements.description.value,
        transport: form.elements.transport.value,
        endpoint: form.elements.endpoint.value,
        headers: mcpHeadersFromForm(form),
        oauth: mcpOAuthFromForm(form),
        enabled
      }, editing);
      const action = editing
        ? async () => {
          const updated = await updateMcpServer(serverId, { ...payload, expectedGeneration });
          // `enabled` is not part of the strict update schema: it has its own lane and its own
          // generation fence, so a changed state is applied there with the generation the update
          // just returned. Sending it in the PATCH body is refused as invalid input.
          if (enabled !== (form.dataset.initialEnabled === 'true')) {
            await setMcpServerEnabled(serverId, enabled, Number(updated?.data?.generation));
          }
        }
        : () => createMcpServer({ ...payload, permissionDefault: 'allow', expectedGeneration: 0 });
      void submitForm(form, 'Saving…', action, async () => {
        document.querySelector('#mcp-server-dialog')?.close();
        const status = document.querySelector('#mcp-dialog-status');
        if (status) status.textContent = '';
        announce('MCP server saved.');
        if (serverId) await loadMcpServerDetail(serverId);
        else await loadMcpServers();
      });
    });
    document.querySelector('#cancel-mcp-server')?.addEventListener('click', () => document.querySelector('#mcp-server-dialog')?.close());
    for (const button of document.querySelectorAll('[data-mcp-edit]')) button.addEventListener('click', (event) => {
      const server = currentMcpServers.find((item) => item.id === event.currentTarget.dataset.mcpEdit) ?? currentMcpServer;
      void listGlobalSecrets().then((result) => {
        secrets = Array.isArray(result.data?.secrets) ? result.data.secrets : [];
        openMcpDialog(server, secrets);
      }).catch((error) => showError(error));
    });
    for (const button of document.querySelectorAll('[data-mcp-toggle]')) button.addEventListener('click', async (event) => {
      const target = event.currentTarget;
      target.disabled = true;
      try {
        await setMcpServerEnabled(target.dataset.mcpToggle, target.dataset.nextEnabled === 'true', Number(target.dataset.generation));
        announce(target.dataset.nextEnabled === 'true' ? 'MCP server enabled.' : 'MCP server disabled.');
        await reloadMcp();
      } catch (error) { showError(error); } finally { target.disabled = false; }
    });
    for (const button of document.querySelectorAll('[data-mcp-test]')) button.addEventListener('click', async (event) => {
      const target = event.currentTarget;
      target.disabled = true;
      try {
        const result = await testMcpServer(target.dataset.mcpTest);
        const data = result.data ?? {};
        announce(data.status === 'connected' ? `Connected — ${data.toolCount ?? 0} tools discovered.` : `Connection failed: ${data.error ?? 'the server did not connect.'}`);
      } catch (error) { showError(error); } finally { target.disabled = false; }
    });
    for (const button of document.querySelectorAll('[data-mcp-refresh]')) button.addEventListener('click', async (event) => {
      const serverId = event.currentTarget.dataset.mcpRefresh || currentMcpServer?.id;
      if (!serverId) return;
      try {
        await refreshMcpServerTools(serverId);
        announce('MCP tools refreshed.');
        await reloadMcp();
      } catch (error) { showError(error); }
    });
    for (const button of document.querySelectorAll('[data-mcp-delete]')) button.addEventListener('click', (event) => confirmAction({
      title: 'Delete MCP server?',
      description: `Delete "${button.dataset.mcpName ?? 'this server'}"? Its cached tools, permission overrides, and recorded logs are removed.`,
      target: button.dataset.mcpDelete,
      label: 'Delete server',
      pendingLabel: 'Deleting…',
      action: async () => {
        await deleteMcpServer(button.dataset.mcpDelete, Number(button.dataset.generation));
        announce('MCP server deleted.');
        navigateTo('/dashboard/mcp-servers');
      }
    }, event.currentTarget));
    for (const button of document.querySelectorAll('[data-mcp-tab]')) button.addEventListener('click', (event) => {
      const serverId = currentMcpServer?.id;
      if (serverId) void loadMcpServerDetail(serverId, event.currentTarget.dataset.mcpTab);
    });
    const toolSearch = document.querySelector('#mcp-tool-search');
    toolSearch?.addEventListener('input', () => {
      const term = toolSearch.value.trim().toLowerCase();
      const scopes = [document.querySelector('.mcp-tools-panel'), content];
      for (const scope of scopes) {
        if (!scope) continue;
        for (const row of scope.querySelectorAll('.desktop-table tbody tr, .mobile-list li')) {
          const match = !term || row.textContent.toLowerCase().includes(term);
          row.hidden = !match;
        }
      }
    });
    document.querySelector('#mcp-permissions-form')?.addEventListener('submit', (event) => {
      event.preventDefault();
      const form = event.currentTarget;
      const serverId = currentMcpServer?.id;
      if (!serverId) return;
      const tools = [];
      for (const select of form.querySelectorAll('select[name^="tool:"]')) tools.push({ name: select.name.slice('tool:'.length), permission: select.value });
      const payload = {
        permissionDefault: form.elements.permissionDefault.value,
        tools,
        expectedGeneration: Number(form.elements.expectedGeneration.value)
      };
      void submitForm(form, 'Saving…', () => setMcpServerPermissions(serverId, payload), async () => {
        announce('MCP permissions saved.');
        await loadMcpServerDetail(serverId, 'permissions');
      });
    });
    document.querySelector('#mcp-load-more-logs')?.addEventListener('click', async (event) => {
      const serverId = currentMcpServer?.id;
      if (!serverId) return;
      const result = await listMcpServerLogs(serverId, event.currentTarget.dataset.cursor);
      currentMcpTraces = [...currentMcpTraces, ...(result.data?.traces ?? [])];
      insertRendered(content, renderMcpServerDetail(currentMcpServer, currentMcpTools, currentMcpTraces, 'logs', result.cursor, currentMcpGateway, currentMcpOAuth));
      bindMcpServersControls();
    });
  }
  async function workspace(id) { return (await api(`/workspaces/${encodeURIComponent(id)}`)).data; }
  /**
   * The Workspace Cockpit. The header carries what an operator decides on, the tab
   * row carries the workspace context, and the Summary reports only observable
   * state — the agent, task and Git reasons join with the phases that expose them.
   */
  async function loadWorkspace(id, tab = 'summary', io) {
    selectNavigation('workspaces');
    document.querySelector('#command-surface').hidden = true; detail.hidden = true;
    disposeTerminalPane();
    const item = await workspace(id);
    // Context is an executor-backed operation. Terminal workspaces must not emit
    // predictable 409s merely because the cockpit shell rendered.
    const contextResult = workspaceHasAction(item, 'workspace_context')
      ? await api(`/workspaces/${encodeURIComponent(id)}/context`).catch(() => undefined)
      : undefined;
    setTitle(repositoryName(item.repositoryUrl), 'Workspace cockpit: summary, agents, runtime, terminal, files, git, automation, deploy, artifacts, and activity.');
    const scope = REPOSITORY_SCOPED_TABS.has(tab) && workspaceTabAvailable(item, tab) ? await repositoryScope(id) : { repositories: [], repository: '' };
    const body = await cockpitTabBody(id, tab, item, contextResult?.data, io, scope);
    // A tab body may need to bind controls once it is in the document, so the Files tab
    // returns its markup plus that hook instead of reaching into the DOM early.
    const markup = typeof body === 'string' ? body : body.markup;
    const finalizeDialog = workspaceHasAction(item, 'workspace_finalize') ? renderFinalizeDialog(item, scope.repository) : '';
    // The selector exists only for a multi-repository workspace, so a single-repository cockpit
    // renders exactly as it always has.
    const selector = scope.repositories.length
      ? renderRepositorySelector({ repositories: scope.repositories, selected: scope.repository, allowRoot: tab !== 'git' })
      : '';
    insertRendered(content, `${renderWorkspaceCockpitHeader(item)}${renderWorkspaceTabs(id, tab, scope.repository)}${selector}${markup}${finalizeDialog}`);
    bindCockpitActions(item, scope.repository);
    if (selector) bindRepositoryScope(id, tab);
    if (typeof body !== 'string' && body.afterRender) body.afterRender();
    if (workspaceTabAvailable(item, tab) && tab === 'runtime') bindRuntimeControls(id);
    if (workspaceTabAvailable(item, tab) && tab === 'git' && (scope.repository || !scope.repositories.length)) bindGitControls(id, scope.repository);
    if (workspaceTabAvailable(item, tab) && tab === 'automation') bindAutomationControls(id);
    if (workspaceTabAvailable(item, tab) && tab === 'deploy') bindDeployControls(id);
  }
  /** Which body a cockpit tab renders, kept out of the loader so the switch stays readable. */
  async function cockpitTabBody(workspaceId, tab, workspace, context, io, scope) {
    if (tab === 'summary') return summaryPanel(workspaceId, workspace, context);
    if (tab === 'agents') return renderWorkspaceAgents(workspaceId);
    if (!workspaceTabAvailable(workspace, tab)) return renderWorkspaceUnavailableTab(workspace, tab);
    if (tab === 'runtime') return runtimePanel(workspaceId, io);
    if (tab === 'terminal') return terminalPanel(workspaceId, scope.repository);
    if (tab === 'files') return filesPanel(workspaceId, scope.repository);
    // Git has no workspace-root state in a multi-repository workspace, and the runner would refuse
    // the reads, so nothing is fetched until the operator chooses a repository.
    if (tab === 'git' && scope.repositories.length && !scope.repository) return renderRepositoryRequired(scope.repositories);
    // The diff toggle is a URL parameter, so a staged/unstaged view is shareable and
    // the back button behaves.
    if (tab === 'git') return gitPanel(workspaceId, new URLSearchParams(location.search).get('staged') === 'true', scope.repository);
    if (tab === 'automation') return automationPanel(workspaceId);
    if (tab === 'deploy') return deployPanel(workspaceId);
    if (tab === 'artifacts') return artifactsPanel(workspaceId);
    if (tab === 'activity') return activityPanel(workspaceId);
    return renderWorkspaceSummary({ workspace, context });
  }
  /** The Files tab inside the cockpit: the same adapters the standalone page used, now
   * rendered under the cockpit header and tab row instead of a two-link context nav. */
  async function filesPanel(workspaceId, repository = '') {
    const parameters = new URLSearchParams(location.search);
    const path = parameters.get('path') ?? '.';
    if (parameters.get('file') === '1') {
      const result = await api(withRepository(`/workspaces/${encodeURIComponent(workspaceId)}/files/content?path=${encodeURIComponent(path)}`, repository));
      return { markup: renderFile(workspaceId, result.data, { repository }), afterRender: () => bindFileEditor(workspaceId, result.data, repository) };
    }
    const result = await api(withRepository(`/workspaces/${encodeURIComponent(workspaceId)}/files?path=${encodeURIComponent(path)}`, repository));
    return { markup: renderFileList(workspaceId, result.data, { repository }), afterRender: () => bindFileOperations(workspaceId, repository) };
  }
  /**
   * The repositories of a multi-repository workspace and the one the URL selects. The registry read
   * is metadata only (`status=false`); a single-repository workspace, or a failed read, yields no
   * repositories, so its tabs keep their workspace-root behaviour.
   */
  async function repositoryScope(workspaceId) {
    const result = await api(`/workspaces/${encodeURIComponent(workspaceId)}/repositories?status=false`).catch(() => undefined);
    const repositories = result?.data?.multiRepository === true && Array.isArray(result.data.repositories) ? result.data.repositories : [];
    const requested = new URLSearchParams(location.search).get('repository') ?? '';
    return { repositories, repository: selectedRepository(repositories, requested)?.alias ?? '' };
  }
  /** Changing the repository starts that tab over at the chosen checkout's root. */
  function bindRepositoryScope(workspaceId, tab) {
    const form = document.querySelector('#repository-scope-form');
    form?.addEventListener('submit', (event) => {
      event.preventDefault();
      navigateTo(workspaceTabHref(workspaceId, tab, String(new FormData(form).get('repository') ?? '')));
    });
  }
  /** Summary, plus the repository explorer when the workspace holds several checkouts. */
  async function summaryPanel(workspaceId, workspace, context) {
    const summary = renderWorkspaceSummary({ workspace, context });
    // The per-checkout status runs in the executor, so it is requested only while the workspace is active.
    const live = workspace?.status === 'ACTIVE';
    const result = await api(`/workspaces/${encodeURIComponent(workspaceId)}/repositories?status=${live ? 'true' : 'false'}`).catch(() => undefined);
    const data = result?.data;
    if (data?.multiRepository !== true || !Array.isArray(data.repositories)) return summary;
    return `${summary}${renderRepositoryExplorer({ workspaceId, repositories: data.repositories, statusAvailable: data.statusAvailable === true })}`;
  }
  /**
   * The Terminal tab. Running terminals of this workspace are offered for re-attach (their retained
   * output replays from the start); nothing opens until the operator asks, so visiting the tab never
   * starts a shell. The pane is disposed on navigation, which stops its loops but leaves the PTY running.
   */
  let activeTerminalPane;
  function disposeTerminalPane() {
    activeTerminalPane?.dispose();
    activeTerminalPane = undefined;
  }
  async function terminalPanel(workspaceId, repository = '') {
    const result = await api(`/workspaces/${encodeURIComponent(workspaceId)}/terminals`).catch(() => undefined);
    const terminals = Array.isArray(result?.data?.terminals) ? result.data.terminals : [];
    return {
      markup: renderTerminalPanel({ workspaceId, terminals }),
      afterRender: () => {
        const root = content.querySelector('#terminal-panel');
        if (!root) return;
        disposeTerminalPane();
        activeTerminalPane = mountTerminalPane({ root, workspaceId, api, announce, onError: showError, terminals, repositoryId: repository });
      }
    };
  }
  /** Operator view of every live terminal; closing one ends its shell after a confirm. */
  async function loadTerminals() {
    selectNavigation('terminals');
    document.querySelector('#command-surface').hidden = true;
    const [terminalsResult, workspacesResult] = await Promise.all([
      api('/terminals'),
      api('/workspaces').catch(() => undefined)
    ]);
    const terminals = Array.isArray(terminalsResult?.data?.terminals) ? terminalsResult.data.terminals : [];
    const workspaces = Array.isArray(workspacesResult?.data?.workspaces) ? workspacesResult.data.workspaces : [];
    insertRendered(content, renderTerminalsIndex({ terminals, workspaces }));
    for (const button of content.querySelectorAll('.close-terminal')) button.addEventListener('click', (event) => {
      const terminalId = button.dataset.terminalId ?? '';
      const workspaceId = button.dataset.workspaceId ?? '';
      void confirmAction({
        title: 'Close this terminal?',
        description: 'The shell and every process it started end now. Unsaved work in that shell is lost; the workspace itself is unchanged.',
        target: terminalId, label: 'Close terminal', pendingLabel: 'Closing…',
        action: async () => {
          await api(`/workspaces/${encodeURIComponent(workspaceId)}/terminals/${encodeURIComponent(terminalId)}/close`, { method: 'POST', body: requestBody({}) });
          announce('Terminal closed.');
          await loadTerminals();
        }
      }, event.currentTarget);
    });
  }
  /** The workspace's retained snapshots, scoped by each record's own workspaceId. */
  async function artifactsPanel(workspaceId) {
    const result = await api(`/workspaces/${encodeURIComponent(workspaceId)}/artifacts`).catch(() => undefined);
    return renderWorkspaceArtifacts({ artifacts: result?.data?.artifacts ?? [] });
  }
  /** The workspace's own activity rows, over the event grammar the Activity Center uses. */
  async function activityPanel(workspaceId) {
    const result = await api(`/workspaces/${encodeURIComponent(workspaceId)}/activity`).catch(() => undefined);
    return renderWorkspaceActivity({ events: result?.data?.events ?? [], workspaceId });
  }
  /** The workspace skill set and its lifecycle hooks. */
  async function automationPanel(workspaceId) {
    const scoped = encodeURIComponent(workspaceId);
    const [skillsResult, hooksResult] = await Promise.all([
      api(`/workspaces/${scoped}/skills`).catch(() => undefined),
      api(`/workspaces/${scoped}/hooks`).catch(() => undefined)
    ]);
    return renderAutomationPanel({
      skills: skillsResult?.data?.skills ?? [], hooks: hooksResult?.data?.hooks ?? [], manifestSha256: hooksResult?.data?.manifestSha256 ?? '',
      skillsRepository: skillsResult?.data, hooksRepository: hooksResult?.data
    });
  }
  /** Deployment targets defined by the repository. */
  async function deployPanel(workspaceId) {
    const result = await api(`/workspaces/${encodeURIComponent(workspaceId)}/deployments`).catch(() => undefined);
    return renderDeployPanel(result?.data?.deployments ?? []);
  }
  /** Hook runs and skill scripts go through the runner's guarded contracts. */
  function bindAutomationControls(workspaceId) {
    const scoped = encodeURIComponent(workspaceId);
    const hookForm = document.querySelector('#hook-run-form');
    hookForm?.addEventListener('submit', (event) => {
      event.preventDefault();
      const name = String(new FormData(hookForm).get('name') ?? '');
      const expectedManifestSha256 = hookForm.dataset.manifestSha256 ?? '';
      // A hook is repository-controlled code, so a manual run confirms first, like a deployment.
      confirmAction({
        title: 'Run this hook?',
        description: 'The hook runs once in this workspace, only if the hook manifest still matches the digest shown.',
        target: `${name} @ ${expectedManifestSha256.slice(0, 16)}`,
        label: 'Run hook', pendingLabel: 'Running…',
        action: async () => {
          const repositoryId = hookForm.dataset.repositoryId;
          await api(`/workspaces/${scoped}/hooks/run`, { method: 'POST', body: requestBody({ name, expectedManifestSha256, ...(repositoryId ? { repositoryId } : {}) }) });
          announce('Hook finished.');
          navigateTo(`/dashboard/workspaces/${scoped}/automation`);
        }
      }, hookForm.querySelector('button[type="submit"]'));
    });
    // A skill run executes in a disposable helper container behind an owner privilege grant. The
    // first request returns the grant the runner minted for this exact skill, script and digest;
    // the owner confirms it, the page approves it and runs once more with it.
    const skillForm = document.querySelector('#skill-run-form');
    skillForm?.addEventListener('submit', (event) => {
      event.preventDefault();
      const values = new FormData(skillForm);
      const name = String(values.get('name') ?? '');
      const script = String(values.get('script') ?? '');
      const contentSha256 = skillForm.querySelector('#skill-run-name')?.selectedOptions?.[0]?.dataset.contentSha256 ?? '';
      const runSkill = (approvalGrantToken) => api(`/workspaces/${scoped}/skills/${encodeURIComponent(name)}/run`, {
        method: 'POST',
        body: requestBody({ script, expectedContentSha256: contentSha256, ...(skillForm.dataset.repositoryId ? { repositoryId: skillForm.dataset.repositoryId } : {}), ...(approvalGrantToken ? { approvalGrantToken } : {}) })
      });
      // The run's output stays on the page, so the tab is not reloaded over it.
      const showResult = (run, failed) => {
        const region = document.querySelector('#skill-run-result');
        insertRendered(region, renderSkillRunResult(run, { failed }));
        announce(failed ? 'Skill script exited with an error.' : 'Skill script finished.');
      };
      const runAndShow = async (approvalGrantToken) => {
        try {
          const result = await runSkill(approvalGrantToken);
          showResult({ ...result?.data, truncated: result?.truncated }, false);
        } catch (error) {
          const failure = skillRunFailure(error);
          if (!failure) throw error;
          showResult(failure, true);
        }
      };
      let grant;
      void submitForm(skillForm, 'Requesting approval…', async () => {
        grant = undefined;
        // A new attempt clears the last result, so it is never read as this run's outcome.
        document.querySelector('#skill-run-result')?.replaceChildren();
        try { await runAndShow(); }
        catch (error) { grant = skillApprovalRequest(error); if (!grant) throw error; }
      }, async () => {
        if (!grant) return;
        const { grantId, expiresAt } = grant;
        confirmAction({
          ...skillRunApprovalPrompt({ name, script, contentSha256, expiresAt }),
          label: 'Approve and run', pendingLabel: 'Running…',
          action: async () => {
            await api(`/privilege-grants/${encodeURIComponent(grantId)}/approve`, { method: 'POST', body: requestBody({}) });
            await runAndShow(grantId);
          },
          // A declined run rejects its grant, so it does not linger on the Approvals page.
          onCancel: () => { void api(`/privilege-grants/${encodeURIComponent(grantId)}/reject`, { method: 'POST', body: requestBody({}) }).catch(() => undefined); }
        }, skillForm.querySelector('button[type="submit"]'));
      });
    });
  }
  /** Deployments are external-effect operations, so each run confirms first. */
  function bindDeployControls(workspaceId) {
    const scoped = encodeURIComponent(workspaceId);
    for (const button of document.querySelectorAll('.run-deployment')) button.addEventListener('click', (event) => {
      const name = button.dataset.deploymentName ?? '';
      void confirmAction({
        title: 'Run this deployment target?',
        description: 'Deployment commands have external effects and run outside the harness sandbox.',
        target: name, label: 'Run deployment', pendingLabel: 'Running…',
        action: async () => {
          await api(`/workspaces/${scoped}/deployments/run`, { method: 'POST', body: requestBody({ name }) });
          announce('Deployment finished.');
          navigateTo(`/dashboard/workspaces/${scoped}/deploy`);
        }
      }, event.currentTarget);
    });
  }
  /** Git status, a bounded diff, recent commits and worktrees in one pass. */
  async function gitPanel(workspaceId, staged = false, repository = '') {
    const scoped = encodeURIComponent(workspaceId);
    const [statusResult, diffResult, logResult, worktreeResult] = await Promise.all([
      api(withRepository(`/workspaces/${scoped}/git/status`, repository)),
      api(withRepository(`/workspaces/${scoped}/git/diff?staged=${staged ? 'true' : 'false'}`, repository)).catch(() => undefined),
      api(withRepository(`/workspaces/${scoped}/git/log?limit=20`, repository)).catch(() => undefined),
      api(withRepository(`/workspaces/${scoped}/worktrees`, repository)).catch(() => undefined)
    ]);
    return renderGitPanel({
      status: statusResult.data ?? {},
      diff: { staged, ...(diffResult?.data ?? {}) },
      log: logResult?.data?.commits ?? [],
      worktrees: worktreeResult?.data?.worktrees ?? []
    });
  }
  /**
   * Git controls. Finalize is the happy path; everything here is either a read-only
   * toggle or an advanced operation that confirms or reports a conflict in place.
   */
  function bindGitControls(workspaceId, repository = '') {
    const scoped = encodeURIComponent(workspaceId);
    // Every Git operation targets the selected checkout; in a single-repository workspace there is
    // none, and the bodies are exactly the workspace-level ones.
    const target = (body) => inRepository(body, repository);
    const gitTab = workspaceTabHref(workspaceId, 'git', repository);
    document.querySelector('.git-diff-toggle')?.addEventListener('click', (event) => {
      const next = event.currentTarget.dataset.staged !== 'true';
      navigateTo(`${gitTab}${gitTab.includes('?') ? '&' : '?'}staged=${next ? 'true' : 'false'}`);
    });
    for (const button of document.querySelectorAll('.remove-worktree')) button.addEventListener('click', (event) => {
      const name = button.dataset.worktreeName ?? '';
      void confirmAction({
        title: 'Remove this worktree?', description: 'The managed worktree is removed; its branch stays in the repository.',
        target: name, label: 'Remove worktree', pendingLabel: 'Removing…',
        action: async () => {
          await api(`/workspaces/${scoped}/worktrees/${encodeURIComponent(name)}`, { method: 'DELETE', body: requestBody(target({})) });
          announce('Worktree removed.');
          navigateTo(gitTab);
        }
      }, event.currentTarget);
    });
    const createForm = document.querySelector('#create-worktree-form');
    createForm?.addEventListener('submit', (event) => {
      event.preventDefault();
      const values = new FormData(createForm);
      void submitForm(createForm, 'Creating…', async () => {
        await api(`/workspaces/${scoped}/worktrees`, { method: 'POST', body: requestBody(target({ name: values.get('name'), ref: values.get('ref') })) });
      }, async () => { announce('Worktree created.'); navigateTo(gitTab); });
    });
    const advanced = document.querySelector('#git-advanced-form');
    advanced?.addEventListener('submit', (event) => {
      event.preventDefault();
      const values = new FormData(advanced);
      const action = String(values.get('action') ?? 'fetch');
      const argument = String(values.get('argument') ?? '').trim();
      const body = action === 'fetch' ? { remote: 'origin' }
        : action === 'pull' ? { remote: 'origin', strategy: 'ff-only' }
          : action === 'checkout' ? { ref: argument }
            : action === 'branch' ? { action: 'create', name: argument }
              : action === 'merge' ? { ref: argument }
                : { action: 'start', upstream: argument };
      void submitForm(advanced, 'Running…', async () => {
        await api(`/workspaces/${scoped}/git/${action}`, { method: 'POST', body: requestBody(target(body)) });
      }, async () => { announce(`Git ${action} completed.`); navigateTo(gitTab); });
    });
  }
  /** The workspace Agents tab reuses the global renderer with a scoped list. */
  async function renderWorkspaceAgents(workspaceId) {
    const result = await api(`/workspaces/${encodeURIComponent(workspaceId)}/agents`);
    return renderAgentsIndex({ agents: result.data?.agents ?? [], filters: { workspaceId } });
  }
  /** Renew, recover, finalize, and close, each with pending state and live feedback. */
  function bindCockpitActions(item, repository = '') {
    const id = item.workspaceId;
    document.querySelector('#renew-workspace-lease')?.addEventListener('click', (event) => void cockpitAction(event.currentTarget, 'Renewing…', () => api(`/workspaces/${encodeURIComponent(id)}/lease-renew`, { method: 'POST', body: requestBody({}) }), (result) => result?.data?.leaseCapped === true
      ? 'Lease renewed only until the maximum workspace lifetime; the workspace still expires then.'
      : 'Workspace lease renewed.'));
    document.querySelector('#recover-workspace')?.addEventListener('click', (event) => void cockpitAction(event.currentTarget, 'Recovering…', () => api(`/workspaces/${encodeURIComponent(id)}/recover`, { method: 'POST', body: requestBody({ mode: 'resume' }) }), 'Workspace recovery requested.'));
    const form = document.querySelector('#finalize-workspace-form');
    form?.addEventListener('submit', (event) => {
      event.preventDefault();
      const values = new FormData(form);
      void submitForm(form, 'Finalizing…', async () => {
        await api(`/workspaces/${encodeURIComponent(id)}/finalize`, {
          method: 'POST',
          // A multi-repository workspace finalizes the checkout chosen in the dialog.
          body: requestBody(inRepository({ all: true, push: values.get('push') === 'on', commitMessage: values.get('commitMessage') }, values.get('repositoryId') || repository))
        });
      }, async () => {
        document.querySelector('#finalize-workspace-dialog')?.close();
        announce('Workspace finalized.');
        await loadWorkspace(id, 'summary');
      });
    });
    bindClose(item);
  }
  async function cockpitAction(button, pendingLabel, action, successMessage) {
    const original = button.textContent;
    button.disabled = true; button.textContent = pendingLabel;
    try {
      const result = await action();
      announce(typeof successMessage === 'function' ? successMessage(result) : successMessage);
      const id = location.pathname.match(/^\/dashboard\/workspaces\/(ws_[A-Za-z0-9_-]{20,80})/)?.[1];
      if (id) await loadWorkspace(id, 'summary');
    } catch (error) { showError(error); }
    finally { button.disabled = false; button.textContent = original; }
  }
  /**
   * The Activity Center reads one server-composed projection: the timeline is merged
   * and labelled by the API, so the browser does not fan out or re-derive categories.
   */
  async function loadActivity() {
    selectNavigation('activity');
    document.querySelector('#command-surface').hidden = true;
    const filter = new URLSearchParams(location.search).get('filter') ?? 'all';
    const result = await api('/activity').catch(() => undefined);
    const events = Array.isArray(result?.data?.events) ? result.data.events : [];
    insertRendered(content, renderActivityCenter({ events, filter }));
    await refreshApprovalsBadge();
  }
  /**
   * Package plans are read alongside the grants. A failed plan read leaves the grants usable and
   * renders the section as off rather than hiding the whole inbox.
   */
  async function readPackagePlans() {
    const result = await api('/package-plans').catch(() => undefined);
    const data = result?.data ?? {};
    return {
      plans: Array.isArray(data.plans) ? data.plans : [],
      packages: { enabled: data.enabled === true, approvalMode: typeof data.approvalMode === 'string' ? data.approvalMode : 'required' }
    };
  }
  const pendingApprovals = (grants, plans, agentApprovals = []) => grants.filter((grant) => grantIsActionable(grant)).length
    + plans.filter((plan) => planIsActionable(plan)).length + agentApprovalsPending(agentApprovals);
  /** The approvals inbox: held agent actions, pending privilege grants, package plans, and their decisions. */
  async function loadApprovals() {
    selectNavigation('approvals');
    document.querySelector('#command-surface').hidden = true;
    const [result, { plans, packages }, agent] = await Promise.all([api('/privilege-grants'), readPackagePlans(), readAgentApprovals()]);
    const grants = Array.isArray(result?.data?.grants) ? result.data.grants : [];
    insertRendered(content, renderApprovals({ grants, plans, packages, agentActions: renderAgentActionApprovals(agent) }));
    updateApprovalsBadge(pendingApprovals(grants, plans, agent.approvals));
    for (const button of document.querySelectorAll('.approve-agent-action, .deny-agent-action')) button.addEventListener('click', (event) => {
      const approving = button.classList.contains('approve-agent-action');
      const step = button.dataset.approvalStep ?? 'this step';
      // The digest is the one rendered on this row, so a decision can never cover an action the operator did not see.
      const request = agentApprovalDecision(button.dataset.approvalId ?? '', approving ? 'approve' : 'deny', button.dataset.approvalDigest ?? '');
      if (!request) return;
      void confirmAction({
        title: approving ? `Approve: ${step}?` : `Deny: ${step}?`,
        description: approving
          ? 'The coding run resumes and performs exactly this action once. The policy is checked again when it runs, so a deny added since still wins. The decision is audited.'
          : 'The coding run fails and the action is not performed; the diff stays available. The decision is audited.',
        target: `Action digest ${request.body.expectedDigest}`, label: approving ? 'Approve' : 'Deny', pendingLabel: approving ? 'Approving…' : 'Denying…',
        action: async () => {
          await api(request.path, { method: 'POST', body: requestBody(request.body) });
          announce(approving ? `Approved: ${step}.` : `Denied: ${step}.`);
          await loadApprovals();
        }
      }, event.currentTarget);
    });
    for (const button of document.querySelectorAll('.approve-grant, .reject-grant')) button.addEventListener('click', (event) => {
      const approving = button.classList.contains('approve-grant');
      const grantId = button.dataset.grantId ?? '';
      void confirmAction({
        title: approving ? 'Approve this privilege request?' : 'Reject this privilege request?',
        description: approving ? 'The command may then run in that workspace under your identity. The decision is audited.' : 'The request is discarded and the command stays blocked. The decision is audited.',
        target: grantId, label: approving ? 'Approve' : 'Reject', pendingLabel: approving ? 'Approving…' : 'Rejecting…',
        action: async () => {
          await api(`/privilege-grants/${encodeURIComponent(grantId)}/${approving ? 'approve' : 'reject'}`, { method: 'POST', body: requestBody({}) });
          announce(approving ? 'Privilege request approved.' : 'Privilege request rejected.');
          await loadApprovals();
        }
      }, event.currentTarget);
    });
    for (const button of document.querySelectorAll('.approve-plan, .reject-plan')) button.addEventListener('click', (event) => {
      const approving = button.classList.contains('approve-plan');
      const planId = button.dataset.planId ?? '';
      // The digest is the one rendered on this row, so an approval can never cover a plan the operator did not see.
      const planDigest = button.dataset.planDigest ?? '';
      const name = button.dataset.planName ?? 'this package';
      void confirmAction({
        title: approving ? `Approve the plan for ${name}?` : `Reject the plan for ${name}?`,
        description: approving
          ? 'An agent may then apply exactly this plan. The runner refuses the approval if the plan digest no longer matches. The decision is audited.'
          : 'The plan can no longer be applied; an agent must create a new plan. The decision is audited.',
        target: `Plan digest ${planDigest}`, label: approving ? 'Approve plan' : 'Reject plan', pendingLabel: approving ? 'Approving…' : 'Rejecting…',
        action: async () => {
          await api(`/package-plans/${encodeURIComponent(planId)}/${approving ? 'approve' : 'reject'}`, {
            method: 'POST', body: requestBody(approving ? { planDigest } : {})
          });
          announce(approving ? `Plan for ${name} approved.` : `Plan for ${name} rejected.`);
          await loadApprovals();
        }
      }, event.currentTarget);
    });
  }
  /** Installed toolbox packages, apply progress, rollback to a release from the history, and uninstall. */
  async function loadPackages() {
    selectNavigation('packages');
    document.querySelector('#command-surface').hidden = true;
    const result = await api('/packages');
    const overview = result?.data ?? {};
    insertRendered(content, renderPackages({ overview }));
    for (const button of document.querySelectorAll('.rollback-package')) button.addEventListener('click', (event) => {
      const { bindingId = '', releaseId = '', generation = '', fromVersion = 'unknown', toVersion = 'unknown' } = button.dataset;
      const name = button.dataset.package ?? 'this package';
      const affected = Number(button.dataset.affected ?? 0);
      const expectedGeneration = Number(generation);
      void confirmAction({
        title: `Roll back ${name} from ${fromVersion} to ${toVersion}?`,
        description: `This replaces the active release for ${affected} ${affected === 1 ? 'workspace' : 'workspaces'}. Workspaces created or recreated afterwards get ${toVersion}; running workspaces keep ${fromVersion} until they are recreated. The rollback is refused if the package changed after this page loaded (expected generation ${expectedGeneration}). It is audited.`,
        target: `${name} ${toVersion} · ${releaseId}`, label: 'Roll back', pendingLabel: 'Rolling back…',
        action: async () => {
          await api('/packages/rollback', { method: 'POST', body: requestBody({ bindingId, releaseId, expectedGeneration }) });
          announce(`${name} rolled back to ${toVersion}.`);
          await loadPackages();
        }
      }, event.currentTarget);
    });
    for (const button of document.querySelectorAll('.remove-package')) button.addEventListener('click', (event) => {
      const { bindingId = '', generation = '', scope = '' } = button.dataset;
      const name = button.dataset.package ?? 'this package';
      const affected = Number(button.dataset.affected ?? 0);
      const expectedGeneration = Number(generation);
      void confirmAction({
        title: `Uninstall ${name}?`,
        description: `This removes the ${scope === 'workspace' ? 'workspace' : 'owner'} binding and its release history for ${affected} ${affected === 1 ? 'workspace' : 'workspaces'}. Workspaces created or recreated afterwards start without ${name}; running workspaces keep it until they are recreated, and releases they still mount are collected later. Installing it again needs a new plan and apply. The uninstall is refused while an apply is running or if the package changed after this page loaded (expected generation ${expectedGeneration}). It is audited.`,
        target: `${name} · ${bindingId}`, label: 'Uninstall', pendingLabel: 'Uninstalling…',
        action: async () => {
          await api('/packages/remove', { method: 'POST', body: requestBody({ bindingId, expectedGeneration }) });
          announce(`${name} uninstalled.`);
          await loadPackages();
        }
      }, event.currentTarget);
    });
  }
  /** The badge appears only while something is pending. */
  function updateApprovalsBadge(count) {
    const badge = document.querySelector('#nav-badge-approvals');
    if (!badge) return;
    badge.textContent = count > 0 ? String(count) : '';
    badge.hidden = count === 0;
  }
  /** The inbox badge, like the approvals badge, appears only while something is unread. */
  function updateInboxBadge(count) {
    const badge = document.querySelector('#nav-badge-inbox');
    if (!badge) return;
    badge.textContent = count > 0 ? String(count) : '';
    badge.hidden = !(count > 0);
  }
  async function loadInbox() {
    selectNavigation('inbox');
    document.querySelector('#command-surface').hidden = true;
    await inboxView.load(content, location.search);
  }
  async function refreshApprovalsBadge() {
    const [result, { plans }, agent] = await Promise.all([api('/privilege-grants').catch(() => undefined), readPackagePlans(), readAgentApprovals()]);
    const grants = Array.isArray(result?.data?.grants) ? result.data.grants : [];
    updateApprovalsBadge(pendingApprovals(grants, plans, agent.approvals));
  }
  /**
   * Global Agents page and the workspace-scoped tab share one renderer and one
   * adapter; the workspace id decides the scope, and filters are URL-backed so a
   * filtered view is shareable.
   */
  async function loadAgents(workspaceId) {
    selectNavigation('agents');
    document.querySelector('#command-surface').hidden = true;
    const parameters = new URLSearchParams(location.search);
    const status = parameters.get('status') ?? '';
    const scope = workspaceId ?? parameters.get('workspaceId') ?? '';
    const profileId = parameters.get('profileId') ?? '';
    const parentAgentId = parameters.get('parentAgentId') ?? '';
    const attention = parameters.get('attention') ?? '';
    const query = new URLSearchParams({
      ...(status ? { status } : {}), ...(scope ? { workspaceId: scope } : {}),
      ...(profileId ? { profileId } : {}), ...(parentAgentId ? { parentAgentId } : {}),
      ...(attention ? { attention } : {})
    });
    const result = await api(`/agents${query.size ? `?${query}` : ''}`);
    insertRendered(content, renderAgentsIndex({ agents: result.data?.agents ?? [], filters: { status, workspaceId: scope, profileId, parentAgentId, attention } }));
    document.querySelector('#agent-filters')?.addEventListener('submit', (event) => {
      event.preventDefault();
      const next = new URLSearchParams();
      for (const [key, value] of new FormData(event.currentTarget)) if (String(value).trim()) next.set(key, String(value).trim());
      navigateTo(`/dashboard/agents${next.size ? `?${next}` : ''}`);
    });
  }
  /** One agent: overview, usage, bounded logs, and the message/cancel controls. */
  async function loadAgentDetail(agentId) {
    selectNavigation('agents');
    document.querySelector('#command-surface').hidden = true;
    const workspaceScope = new URLSearchParams(location.search).get('workspaceId');
    const query = workspaceScope ? `?workspaceId=${encodeURIComponent(workspaceScope)}` : '';
    const [statusResult, logsResult] = await Promise.all([
      api(`/agents/${encodeURIComponent(agentId)}${query}`),
      api(`/agents/${encodeURIComponent(agentId)}/logs${query}`).catch(() => undefined)
    ]);
    const agent = statusResult.data;
    setTitle('Agent detail', 'One coding agent: status, usage, bounded logs, and control.');
    insertRendered(content, renderAgentDetail({ agent, logs: logsResult?.data?.events ?? [] }));
    bindAgentControls(agent, agentId);
    // Traces enrich the page: the panel loads on its own and stays hidden when traces are off.
    void traceViews.loadAgentPanel(content.querySelector('#agent-traces'), agentId);
  }
  async function loadTraces() {
    selectNavigation('traces');
    document.querySelector('#command-surface').hidden = true;
    await traceViews.loadList(content, location.search);
  }
  async function loadTraceDetail(traceId) {
    selectNavigation('traces');
    document.querySelector('#command-surface').hidden = true;
    setTitle('Trace', 'One agent run: spans, timings, tokens, cost, and reconciliation with usage.');
    await traceViews.loadDetail(content, traceId);
  }
  function bindAgentControls(agent, agentId) {
    const form = document.querySelector('#agent-message-form');
    form?.addEventListener('submit', (event) => {
      event.preventDefault();
      const values = new FormData(form);
      // The contract requires an idempotency key, so a retry cannot double-deliver.
      const idempotencyKey = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      void submitForm(form, 'Sending…', async () => {
        await api(`/agents/${encodeURIComponent(agentId)}/messages`, {
          method: 'POST',
          body: requestBody({ workspaceId: agent.workspaceId, message: values.get('message'), mode: values.get('mode'), idempotencyKey })
        });
      }, async () => { announce('Message sent to the agent.'); await loadAgentDetail(agentId); });
    });
    document.querySelector('#cancel-agent')?.addEventListener('click', (event) => confirmAction({
      title: 'Cancel this agent and its children?',
      description: 'Cancellation cascades to every agent this one spawned and cannot be undone.',
      target: agentId, label: 'Cancel agent', pendingLabel: 'Cancelling…',
      action: async () => {
        await api(`/agents/${encodeURIComponent(agentId)}/cancel`, { method: 'POST', body: requestBody({ workspaceId: agent.workspaceId }) });
        announce('Agent cancelled.');
        await loadAgentDetail(agentId);
      }
    }, event.currentTarget));
  }
  async function loadFiles(id) {
    // Files is a cockpit tab, so it delegates rather than rendering a standalone page.
    await loadWorkspace(id, 'files');
  }
  /** Tasks, the dependency graph and sessions: one bounded read each. */
  async function runtimePanel(workspaceId, io) {
    const [runtimeResult, graphResult] = await Promise.all([
      api(`/workspaces/${encodeURIComponent(workspaceId)}/runtime`),
      api(`/workspaces/${encodeURIComponent(workspaceId)}/tasks/graph`).catch(() => undefined)
    ]);
    return renderRuntimePanel({
      tasks: runtimeResult.data?.tasks ?? [],
      sessions: runtimeResult.data?.sessions ?? [],
      graph: graphResult?.data ?? {},
      io
    });
  }
  /**
   * Runtime controls. Cancel and close confirm first; reading a session is a bounded,
   * read-only call that never sends input, so the dashboard stays a viewer here.
   */
  function bindRuntimeControls(workspaceId) {
    for (const button of document.querySelectorAll('.cancel-task')) button.addEventListener('click', (event) => {
      const scoped = button.dataset.taskId ?? '';
      void confirmAction({
        title: 'Cancel this task?', description: 'The command stops and anything depending on it stays blocked.',
        target: scoped, label: 'Cancel task', pendingLabel: 'Cancelling…',
        action: async () => {
          await api(`/workspaces/${encodeURIComponent(workspaceId)}/tasks/${encodeURIComponent(scoped)}/cancel`, { method: 'POST', body: requestBody({}) });
          announce('Task cancelled.');
          await loadRuntime(workspaceId);
        }
      }, event.currentTarget);
    });
    for (const button of document.querySelectorAll('.read-session')) button.addEventListener('click', async () => {
      const scoped = button.dataset.sessionId ?? '';
      const result = await api(`/workspaces/${encodeURIComponent(workspaceId)}/sessions/${encodeURIComponent(scoped)}/io`).catch(() => undefined);
      await loadRuntime(workspaceId, result?.data);
    });
    for (const button of document.querySelectorAll('.close-session')) button.addEventListener('click', (event) => {
      const scoped = button.dataset.sessionId ?? '';
      void confirmAction({
        title: 'Close this session?', description: 'The session ends and its retained output stays readable.',
        target: scoped, label: 'Close session', pendingLabel: 'Closing…',
        action: async () => {
          await api(`/workspaces/${encodeURIComponent(workspaceId)}/sessions/${encodeURIComponent(scoped)}/close`, { method: 'POST', body: requestBody({}) });
          announce('Session closed.');
          await loadRuntime(workspaceId);
        }
      }, event.currentTarget);
    });
    const form = document.querySelector('#open-session-form');
    form?.addEventListener('submit', (event) => {
      event.preventDefault();
      const values = new FormData(form);
      const idempotencyKey = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      void submitForm(form, 'Opening…', async () => {
        await api(`/workspaces/${encodeURIComponent(workspaceId)}/sessions`, {
          method: 'POST',
          body: requestBody({ name: values.get('name'), cwd: String(values.get('cwd') ?? '.'), idempotencyKey })
        });
      }, async () => { announce('Session opened.'); await loadRuntime(workspaceId); });
    });
  }
  async function loadRuntime(id, io) {
    // Runtime is a cockpit tab too, so it delegates rather than dropping the cockpit.
    await loadWorkspace(id, 'runtime', io);
  }
  function openFileConflict(id, localContent, invoker) {
    const conflictDialog = document.querySelector('#file-conflict-dialog'); const copyStatus = document.querySelector('#file-conflict-status');
    const recovery = conflictRecovery(localContent, {
      reviewLatest: async () => { conflictDialog.close(); await loadFiles(id); },
      copyChanges: async (value) => { await globalThis.navigator.clipboard.writeText(value); copyStatus.textContent = 'Your changes were copied.'; },
      cancel: () => { conflictDialog.close(); invoker.focus({ preventScroll: true }); }
    });
    conflictDialog.querySelector('#review-latest').onclick = () => void recovery.reviewLatest(); conflictDialog.querySelector('#copy-changes').onclick = () => void recovery.copyChanges(); conflictDialog.querySelector('#cancel-conflict').onclick = recovery.cancel;
    conflictDialog.addEventListener('cancel', (event) => { event.preventDefault(); recovery.cancel(); }, { once: true });
    copyStatus.textContent = ''; conflictDialog.showModal(); conflictDialog.querySelector('#cancel-conflict').focus();
  }
  function bindFileEditor(id, file, repository = '') {
    const editor = document.querySelector('#file-editor');
    editor.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (isBinaryFileRead(file)) { showError(new Error('This file is binary or not valid UTF-8 text, so saving the lossy preview would corrupt it.')); return; }
      if (!isWholeFileRead(file)) { showError(new Error('Only part of this file was loaded, so it cannot be saved as a whole. Use the text patch instead.')); return; }
      const form = new FormData(event.currentTarget); const localContent = String(form.get('content') ?? '');
      try { await api(`/workspaces/${encodeURIComponent(id)}/files/content`, { method: 'PUT', body: requestBody(inRepository({ path: file.path, content: localContent, expectedSha256: form.get('sha') }, repository)) }); announce('File saved.'); await loadFiles(id); }
      catch (error) { if (error.status === 409) openFileConflict(id, localContent, editor.querySelector('textarea')); else showError(error); }
    });
    document.querySelector('#patch-form').addEventListener('submit', async (event) => {
      event.preventDefault(); const patchForm = event.currentTarget;
      await submitPatchForm({
        form: patchForm, workspaceId: id, file, request: api, repositoryId: repository,
        onSaved: async () => { announce('Text patch applied.'); await loadFiles(id); },
        onConflict: ({ copyText }, invoker) => openFileConflict(id, copyText, invoker),
        onError: showError
      });
    });
    document.querySelector('#delete-file').addEventListener('click', (event) => confirmAction({ title: 'Delete file?', description: `Delete ${file.path} from this workspace?`, target: file.path, label: 'Delete file', pendingLabel: 'Deleting…', action: async () => { await api(`/workspaces/${encodeURIComponent(id)}/files/content`, { method: 'DELETE', body: requestBody(inRepository({ path: file.path, recursive: false, expectedSha256: file.sha256 }, repository)) }); navigateTo(filesHref(id, '.', { repository })); } }, event.currentTarget));
  }
  function bindFileOperations(id, repository = '') {
    document.querySelector('#folder-form').addEventListener('submit', async (event) => { event.preventDefault(); const form = new FormData(event.currentTarget); try { await api(`/workspaces/${encodeURIComponent(id)}/files/directory`, { method: 'POST', body: requestBody(inRepository({ path: form.get('path'), recursive: true }, repository)) }); announce('Folder created.'); await loadFiles(id); } catch (error) { showError(error); } });
    document.querySelector('#move-form').addEventListener('submit', async (event) => { event.preventDefault(); const form = new FormData(event.currentTarget); try { await api(`/workspaces/${encodeURIComponent(id)}/files/move`, { method: 'POST', body: requestBody(inRepository({ source: form.get('source'), destination: form.get('destination'), overwrite: false }, repository)) }); announce('Path moved.'); await loadFiles(id); } catch (error) { showError(error); } });
  }
  function bindClose(item) {
    document.querySelector('#close-workspace')?.addEventListener('click', (event) => confirmAction({ title: 'Close workspace?', description: 'This stops the executor and removes the workspace checkout. This cannot be undone.', target: `${repositoryName(item.repositoryUrl)} ${item.workspaceId}`, label: 'Close workspace', pendingLabel: 'Closing…', action: async () => { await api(`/workspaces/${encodeURIComponent(item.workspaceId)}/close`, { method: 'POST', body: requestBody({ expectedGeneration: item.version }) }); navigateTo('/dashboard'); } }, event.currentTarget));
  }
  function confirmAction(options, invoker) {
    document.querySelector('#confirm-title').textContent = options.title; document.querySelector('#confirm-description').textContent = options.description; document.querySelector('#confirm-target').textContent = options.target; confirm.open(options, invoker);
  }
  document.querySelector('#workspace-filter').addEventListener('submit', (event) => { event.preventDefault(); navigateTo(`/dashboard?${new URLSearchParams(new FormData(event.currentTarget))}`); });
  document.querySelector('#refresh').addEventListener('click', async () => { announce('Refreshing…'); await load(); announce('Workspace data refreshed.'); });
  const menu = createModalController({ panel: sidebar, backgrounds: [main], trigger: menuButton, initialFocus: () => sidebar.querySelector('a'), onOpen: () => { sidebar.classList.add('open'); menuButton.setAttribute('aria-expanded', 'true'); }, onClose: () => { sidebar.classList.remove('open'); menuButton.setAttribute('aria-expanded', 'false'); } });
  menuButton.addEventListener('click', () => menu.active ? menu.close() : menu.open());
  document.querySelector('#nav-toggle').addEventListener('click', (event) => {
    const collapsed = document.querySelector('.app-shell').classList.toggle('nav-collapsed');
    event.currentTarget.setAttribute('aria-expanded', String(!collapsed));
    event.currentTarget.setAttribute('aria-label', collapsed ? 'Expand navigation' : 'Collapse navigation');
  });
  const themeToggle = document.querySelector('#theme-toggle');
  const themeIcons = themeToggle.querySelectorAll('svg[data-theme-value]');
  function renderThemeToggle() {
    const active = normalizeTheme(document.documentElement.dataset.theme);
    // `hidden` is an HTMLElement property; on an SVGElement the property form is an
    // expando and never reflects to the attribute, so set the attribute directly.
    for (const icon of themeIcons) {
      if (icon.dataset.themeValue === active) icon.removeAttribute('hidden');
      else icon.setAttribute('hidden', '');
    }
    themeToggle.setAttribute('aria-label', themeActionLabel(active));
  }
  themeToggle.addEventListener('click', () => {
    const value = nextTheme(document.documentElement.dataset.theme);
    if (value === 'system') delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = value;
    renderThemeToggle();
    announce(`Theme set to ${value}.`);
    void api('/preferences', { method: 'PUT', body: requestBody({ theme: value }) }).catch(() => announce('Theme preference was not saved.'));
  });
  renderThemeToggle();
  const paletteDialog = document.querySelector('#command-palette');
  const paletteInput = document.querySelector('#palette-input');
  const paletteResults = document.querySelector('#palette-results');
  const paletteStatus = document.querySelector('#palette-status');
  const openPaletteButton = document.querySelector('#open-palette');
  function invalidatePalette() {
    paletteLoader.invalidate();
  }
  function announcePaletteStatus(message) {
    globalThis.clearTimeout(paletteAnnounceTimer);
    paletteAnnounceTimer = globalThis.setTimeout(() => { paletteStatus.textContent = message; }, 150);
  }
  function renderPalette(query) {
    const entries = rankPaletteMatches(paletteLoader.read() ?? PALETTE_PAGE_COMMANDS, query);
    if (paletteActive >= entries.length) paletteActive = entries.length - 1;
    if (paletteActive < 0 && entries.length) paletteActive = 0;
    if (!entries.length) paletteActive = -1;
    insertRendered(paletteResults, renderPaletteResults(entries, paletteActive));
    paletteInput.setAttribute('aria-expanded', String(entries.length > 0));
    if (paletteActive >= 0) paletteInput.setAttribute('aria-activedescendant', `palette-opt-${paletteActive}`);
    else paletteInput.removeAttribute('aria-activedescendant');
    paletteResults.querySelector(`#palette-opt-${paletteActive}`)?.scrollIntoView({ block: 'nearest' });
    return entries;
  }
  function openPalette(invoker) {
    if (paletteDialog.open || document.querySelector('dialog[open]')) return;
    paletteInvoker = invoker ?? null;
    paletteActive = -1;
    paletteInput.value = '';
    paletteDialog.showModal();
    const entries = renderPalette('');
    paletteInput.focus({ preventScroll: true });
    announcePaletteStatus(`${entries.length} results.`);
    void paletteLoader.ensure().then(() => {
      if (!paletteDialog.open) return;
      announcePaletteStatus(`${renderPalette(paletteInput.value).length} results.`);
    }).catch(() => undefined);
  }
  function closePalette() {
    if (paletteDialog.open) paletteDialog.close();
    paletteInvoker?.focus({ preventScroll: true });
  }
  paletteInput.addEventListener('input', () => {
    announcePaletteStatus(`${renderPalette(paletteInput.value).length} results.`);
  });
  paletteInput.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') { event.preventDefault(); closePalette(); return; }
    const options = paletteResults.querySelectorAll('[role="option"]');
    if (!options.length) return;
    if (event.key === 'ArrowDown') paletteActive = (paletteActive + 1) % options.length;
    else if (event.key === 'ArrowUp') paletteActive = (paletteActive - 1 + options.length) % options.length;
    else if (event.key === 'Home') paletteActive = 0;
    else if (event.key === 'End') paletteActive = options.length - 1;
    else if (event.key === 'Enter') {
      const href = options[paletteActive]?.dataset.href;
      if (href) { event.preventDefault(); navigateTo(href); }
      return;
    } else return;
    event.preventDefault();
    renderPalette(paletteInput.value);
  });
  // Keep focus in the input: mousedown must not move it into the listbox.
  paletteResults.addEventListener('mousedown', (event) => { if (event.target.closest?.('[role="option"]')) event.preventDefault(); });
  paletteResults.addEventListener('click', (event) => {
    const href = event.target.closest?.('[role="option"]')?.dataset.href;
    if (href) navigateTo(href);
  });
  paletteDialog.addEventListener('cancel', (event) => { event.preventDefault(); closePalette(); });
  dismissOnBackdrop(paletteDialog, closePalette);
  openPaletteButton.addEventListener('click', (event) => openPalette(event.currentTarget));
  document.addEventListener('keydown', (event) => {
    if (!isPaletteHotkey(event)) return;
    // Inside the terminal, Ctrl+K belongs to the shell (kill to end of line); the release chord leaves it first.
    if (event.target?.closest?.('.terminal-surface')) return;
    event.preventDefault();
    if (paletteDialog.open) { closePalette(); return; }
    openPalette(openPaletteButton);
  });
  // The cockpit's "More actions" disclosure floats over the page as a menu, so it closes like one:
  // Escape returns focus to its summary, and a click or focus move outside dismisses it.
  const openActionMenu = () => document.querySelector('.cockpit-actions details.row-edit[open]');
  document.addEventListener('keydown', (event) => {
    const menu = event.key === 'Escape' ? openActionMenu() : null;
    if (!menu) return;
    menu.open = false;
    menu.querySelector('summary')?.focus();
  });
  document.addEventListener('click', (event) => {
    const menu = openActionMenu();
    if (menu && !menu.contains(event.target)) menu.open = false;
  });
  document.addEventListener('focusin', (event) => {
    const menu = openActionMenu();
    if (menu && !menu.contains(event.target)) menu.open = false;
  });
  // Header identity: the editable display name wins, then the verified assertion.
  function applyIdentity(data) {
    const identity = data?.identity ?? {};
    const display = profileDisplayName(data);
    document.querySelector('#profile-name').textContent = display;
    document.querySelector('#profile-email').textContent = identity.email ?? '';
    const parts = String(display).trim().split(/[\s@._-]+/).filter(Boolean).slice(0, 2);
    document.querySelector('#profile-avatar').textContent = (parts.map((part) => part[0]).join('') || '?').toUpperCase();
  }
  async function refreshIdentity() {
    try { applyIdentity((await api('/profile')).data); } catch { /* identity chip keeps its last value */ }
  }
  void refreshIdentity();
  document.addEventListener('click', (event) => { if (event.target.closest?.('a[href]')) apiKeyReveal.clear(); }, { capture: true });
  document.addEventListener('click', (event) => {
    const trigger = event.target.closest?.('[data-copy]');
    if (!trigger) return;
    void globalThis.navigator.clipboard.writeText(trigger.dataset.copy).then(() => announce('Copied to clipboard.')).catch(() => announce('Copy failed. Select and copy the value manually.'));
  });
  addEventListener('pagehide', () => { apiKeyReveal.clear(); paletteLoader.invalidate(); });
  /**
   * The launch dialog shows what the preview would resolve, so a conflict is visible before launch
   * rather than discovered when the resolver refuses. The sets load once: reopening the dialog is not
   * a reason to re-request what has not changed.
   */
  function wireOpenWorkspaceSkillSets() {
    const dialog = document.querySelector('#open-workspace-dialog');
    const openButton = document.querySelector('#open-workspace-btn');
    const select = document.querySelector('#open-skill-sets-select');
    const chips = document.querySelector('#open-skill-sets-chips');
    const conflictBox = document.querySelector('#open-skill-conflicts');
    const previewBox = document.querySelector('#open-workspace-preview');
    const submit = document.querySelector('#submit-open-workspace');
    if (!dialog || !openButton || !select) return;

    const controller = createLaunchSkillSetController({
      submit,
      loadSets: async () => (await api('/skill-sets')).data.sets ?? [],
      preview: async (skillSets, skillOverrides) => (await api('/skill-sets/preview', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ skillSets, skillOverrides })
      })).data
    });

    function paint(result) {
      const chosen = controller.chosen();
      if (chips) insertRendered(chips, renderSkillSetChips(controller.sets().filter((set) => chosen.includes(set.id)).map((set) => set.name)));
      if (conflictBox) insertRendered(conflictBox, renderSkillConflicts(controller.conflictList(), controller.overrides()));
      if (previewBox) previewBox.textContent = `${(result.resolved ?? []).length} skill(s) resolved.`;
    }

    openButton.addEventListener('click', () => {
      dialog.showModal();
      void controller.load()
        .then(() => { insertRendered(select, renderSkillSetOptions(controller.sets())); })
        .catch(showError);
    });

    select.addEventListener('change', () => {
      controller.choose([...select.selectedOptions].map((option) => option.value));
      void controller.refresh().then(paint).catch(showError);
    });

    // A conflict radio is the operator's override, and it is what releases the launch button.
    conflictBox?.addEventListener('change', (event) => {
      const name = event.target?.closest?.('fieldset')?.dataset?.conflictName;
      if (!name || !event.target?.value) return;
      void controller.resolve(name, event.target.value).then(paint).catch(showError);
    });

    const form = document.querySelector('#open-workspace-form');
    const statusLine = document.querySelector('#open-workspace-status');
    const launcher = createOpenWorkspaceController({
      values: () => {
        const fields = new FormData(form);
        return { repositoryUrl: fields.get('repositoryUrl'), ref: fields.get('ref'), networkProfile: fields.get('networkProfile') };
      },
      skills: () => controller.body(),
      post: (body) => api('/workspaces', { method: 'POST', body: requestBody(body) }),
      setBusy: (busy) => {
        if (submit) submit.disabled = busy || controller.blocked();
        if (busy) form.setAttribute('aria-busy', 'true'); else form.removeAttribute('aria-busy');
      },
      setStatus: (text) => { if (statusLine) statusLine.textContent = text; },
      opened: (workspaceId) => {
        dialog.close();
        navigateTo(`/dashboard/workspaces/${encodeURIComponent(workspaceId)}`);
      }
    });
    form?.addEventListener('submit', (event) => {
      event.preventDefault();
      // The button is disabled while a conflict is unresolved; Enter in a field must not bypass that.
      if (controller.blocked()) { if (statusLine) statusLine.textContent = 'Resolve the skill conflicts before launching.'; return; }
      void launcher.submit();
    });
    document.querySelector('#cancel-open-workspace')?.addEventListener('click', () => { if (!launcher.pending) dialog.close(); });
  }

  // Same-origin Dashboard links stay inside the live shell. Modified clicks,
  // downloads, hash jumps and links outside /dashboard keep normal browser behavior.
  document.addEventListener('click', (event) => {
    if (event.defaultPrevented || (event.button !== undefined && event.button !== 0) || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const anchor = event.target.closest?.('a[href]');
    if (!anchor || anchor.hasAttribute('download')) return;
    const target = anchor.getAttribute('target');
    if (target && target !== '_self') return;
    const href = anchor.getAttribute('href');
    if (!href || href.startsWith('#')) return;
    const path = dashboardLinkPath(href, location.href);
    if (!path) return;
    event.preventDefault();
    navigateTo(path);
  });
  function closeWorkspaceDrawerForNavigation() {
    if (!workspaceDrawerController?.active) return;
    suppressWorkspaceDrawerHistory = true;
    workspaceDrawerController.close();
    suppressWorkspaceDrawerHistory = false;
  }
  function prepareSameDocumentNavigation() {
    if (paletteDialog.open) closePalette();
    if (menu.active) menu.close();
    closeWorkspaceDrawerForNavigation();
    detail.hidden = true;
    document.querySelector('.app-shell').classList.remove('has-detail');
  }
  addEventListener(DASHBOARD_NAVIGATION_EVENT, () => {
    prepareSameDocumentNavigation();
    void load();
  });
  addEventListener('popstate', () => {
    prepareSameDocumentNavigation();
    void load();
  });
  wireOpenWorkspaceSkillSets();
  void load();
}

if (typeof document !== 'undefined') initializeDashboard();
