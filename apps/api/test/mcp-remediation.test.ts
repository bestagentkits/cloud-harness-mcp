import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport, type AuthInfo } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it } from 'vitest';
import {
  REMEDIATION_DASHBOARD_PATHS,
  ToolResultSchema,
  type ErrorCode,
  type RunnerPrincipalSelector,
  type ToolResult
} from '@cloud-harness/contracts';
import { dashboardLinksFor, remediationFor, withRemediation } from '../src/mcp-remediation.js';
import { formatToolResultText } from '../src/mcp-response-text.js';
import { createCloudHarnessServerFactory } from '../src/mcp-server.js';
import type { RunnerClient } from '../src/runner-client.js';

const WORKSPACE_ID = `ws_${'a'.repeat(24)}`;
const OPERATION_ID = `op_${'b'.repeat(24)}`;
// Values an error message, a repository, or a caller could carry; none may reach a remediation.
const OWNER_ID = 'owner-subject-6f1c2a';
const TOKEN = 'ghu_secretTokenValue0123456789abcdef';
const HOSTILE = `owner ${OWNER_ID} token ${TOKEN} see https://evil.example/dashboard/approvals?owner=${OWNER_ID} ../../etc`;

function failure(code: ErrorCode, extra: Partial<NonNullable<ToolResult['error']>> = {}, data?: unknown): ToolResult {
  return {
    ok: false,
    message: HOSTILE,
    ...(data === undefined ? {} : { data }),
    error: { code, message: HOSTILE, retryable: false, ...extra },
    truncated: false
  };
}

describe('error remediation', () => {
  it.each<[ErrorCode, string, string | undefined]>([
    ['PRIVILEGE_APPROVAL_REQUIRED', 'owner_approval', '/dashboard/approvals'],
    ['PACKAGE_APPROVAL_REQUIRED', 'owner_approval', '/dashboard/approvals'],
    ['OWNER_APPROVAL_REQUIRED', 'owner_approval', '/dashboard/models'],
    ['STALE_HEAD', 'refresh_and_retry', undefined],
    ['CONFLICT', 'refresh_and_retry', undefined],
    ['LIMIT_EXCEEDED', 'reduce_request', '/dashboard/models'],
    ['AUTHORIZATION_REQUIRED', 'authorize', '/dashboard/mcp-servers'],
    ['GITHUB_USER_AUTHORIZATION_REQUIRED', 'authorize', '/dashboard/integrations/github']
  ])('maps %s to a %s remediation', (code, kind, dashboardUrl) => {
    const remediation = remediationFor(failure(code), { toolName: 'agent_spawn', input: { workspaceId: WORKSPACE_ID }, dashboard: true });
    expect(remediation?.kind).toBe(kind);
    expect(remediation?.dashboardUrl).toBe(dashboardUrl);
  });

  it('sends an unapproved project recipe to the Agent policies page, not the Models page', () => {
    const remediation = remediationFor(failure('OWNER_APPROVAL_REQUIRED'), { toolName: 'task_recipe', input: { workspaceId: WORKSPACE_ID }, dashboard: true });
    expect(remediation).toMatchObject({ kind: 'owner_approval', dashboardUrl: '/dashboard/settings/agent-policies' });
    expect(remediation?.summary).toContain('recipe');
  });

  it('never repeats the error text, owner ids, or tokens, and links only to allowlisted relative paths', () => {
    const codes: ErrorCode[] = [
      'PRIVILEGE_APPROVAL_REQUIRED', 'PACKAGE_APPROVAL_REQUIRED', 'OWNER_APPROVAL_REQUIRED', 'STALE_HEAD', 'STALE_GENERATION',
      'CONFLICT', 'LIMIT_EXCEEDED', 'AUTHORIZATION_REQUIRED', 'GITHUB_USER_AUTHORIZATION_REQUIRED', 'TIMEOUT', 'INVALID_INPUT'
    ];
    for (const code of codes) {
      for (const toolName of ['agent_spawn', 'files_write', 'operation_wait', 'model_profile_update', 'task_recipe', undefined]) {
        const result = failure(code, { resumeAction: 'dashboard:models', repository: OWNER_ID, operation: TOKEN }, { operationId: OPERATION_ID, owner: OWNER_ID });
        const enriched = withRemediation(result, {
          toolName, dashboard: true,
          input: { workspaceId: WORKSPACE_ID, operationId: OPERATION_ID, ownerId: OWNER_ID, token: TOKEN, content: HOSTILE }
        });
        const remediation = enriched.error?.remediation;
        expect(ToolResultSchema.parse(enriched)).toEqual(enriched);
        if (!remediation) continue;
        const serialized = JSON.stringify(remediation);
        expect(serialized, `${code}/${toolName}`).not.toContain(OWNER_ID);
        expect(serialized, `${code}/${toolName}`).not.toContain(TOKEN);
        expect(serialized, `${code}/${toolName}`).not.toContain('evil.example');
        if (remediation.dashboardUrl !== undefined) {
          expect(REMEDIATION_DASHBOARD_PATHS).toContain(remediation.dashboardUrl);
          expect(remediation.dashboardUrl).toMatch(/^\/dashboard\/[a-z/-]+$/u);
        }
      }
    }
  });

  it('rejects a dashboardUrl outside the allowlist at the schema boundary', () => {
    for (const dashboardUrl of ['https://evil.example/dashboard/models', '/dashboard/models?owner=x', '/dashboard/workspaces/ws_x', '//evil.example']) {
      const parsed = ToolResultSchema.safeParse({
        ok: false, message: 'x', truncated: false,
        error: { code: 'CONFLICT', message: 'x', retryable: false, remediation: { kind: 'refresh_and_retry', summary: 'x', dashboardUrl } }
      });
      expect(parsed.success, dashboardUrl).toBe(false);
    }
  });

  it('omits dashboard links where the instance serves no Dashboard', () => {
    const remediation = remediationFor(failure('PRIVILEGE_APPROVAL_REQUIRED'), { dashboard: false });
    expect(remediation?.kind).toBe('owner_approval');
    expect(remediation?.dashboardUrl).toBeUndefined();
  });

  it('suggests a wait on the owned operation after an operation_wait timeout', () => {
    const remediation = remediationFor(failure('TIMEOUT', { retryable: true }), { toolName: 'operation_wait', input: { operationId: OPERATION_ID } });
    expect(remediation).toEqual({
      kind: 'wait_for_operation',
      summary: expect.any(String),
      waitOperationId: OPERATION_ID,
      suggestedCall: { tool: 'operation_wait', arguments: { operationId: OPERATION_ID } }
    });
    expect(remediationFor(failure('TIMEOUT'), { toolName: 'operation_wait', input: { operationId: 'not-an-operation' } })).toBeUndefined();
  });

  it('suggests waiting on the same approval or agent after an operation_wait timeout', () => {
    const approvalId = `apv_${'a'.repeat(32)}`;
    expect(remediationFor(failure('TIMEOUT', { retryable: true }), { toolName: 'operation_wait', input: { approvalId } })).toEqual({
      kind: 'wait_for_approval',
      summary: expect.any(String),
      waitApprovalId: approvalId,
      suggestedCall: { tool: 'operation_wait', arguments: { approvalId } }
    });
    // An activation request is waitable, but it is not an id the remediation names as an approval to decide.
    const activationId = `oar_${'b'.repeat(32)}`;
    const activation = remediationFor(failure('TIMEOUT', { retryable: true }), { toolName: 'operation_wait', input: { approvalId: activationId } });
    expect(activation?.waitApprovalId).toBeUndefined();
    expect(activation?.suggestedCall).toEqual({ tool: 'operation_wait', arguments: { approvalId: activationId } });
    const agentId = `agent_${'c'.repeat(24)}`;
    expect(remediationFor(failure('TIMEOUT', { retryable: true }), { toolName: 'operation_wait', input: { agentId } })).toEqual({
      kind: 'wait_for_operation',
      summary: expect.any(String),
      suggestedCall: { tool: 'operation_wait', arguments: { agentId } }
    });
    expect(remediationFor(failure('TIMEOUT'), { toolName: 'operation_wait', input: { approvalId: 'apv_not-an-id' } })).toBeUndefined();
  });

  it('passes successes and existing remediation through unchanged', () => {
    const ok: ToolResult = { ok: true, message: 'done', truncated: false };
    expect(withRemediation(ok, { dashboard: true })).toBe(ok);
    const preset = failure('CONFLICT', { remediation: { kind: 'configure', summary: 'preset' } });
    expect(withRemediation(preset, { dashboard: true })).toBe(preset);
  });

  it('renders the remediation in the text content', () => {
    const text = formatToolResultText(withRemediation(failure('STALE_HEAD'), { toolName: 'git_push', input: { workspaceId: WORKSPACE_ID } }));
    expect(text).toContain('Next step [refresh_and_retry]:');
    expect(text).toContain(`Suggested call: git_status {"workspaceId":"${WORKSPACE_ID}"}`);
    const approval = formatToolResultText(withRemediation(failure('PRIVILEGE_APPROVAL_REQUIRED'), { dashboard: true }));
    expect(approval).toContain('Dashboard: /dashboard/approvals');
  });

  it('names only Dashboard paths the React app routes', () => {
    const routes = readdirSync(fileURLToPath(new URL('../../dashboard/src/routes/', import.meta.url)))
      // A trailing `_` on a segment (`settings_.agent-policies`) only opts out of the parent layout.
      .map((file) => `/dashboard/${file.replace(/\.tsx$/u, '').replace(/\.index$/u, '').split('.').map((segment) => segment.replace(/_$/u, '')).join('/')}`);
    for (const path of REMEDIATION_DASHBOARD_PATHS) expect(routes, path).toContain(path);
  });
});

describe('remediation over MCP', () => {
  const closers: Array<() => Promise<void>> = [];
  afterEach(async () => { await Promise.all(closers.splice(0).map((close) => close())); });

  it('attaches remediation to structured content and text for a runner refusal', async () => {
    const runner = {
      async call() {
        return {
          ok: false, message: 'approval needed', truncated: false,
          error: { code: 'PRIVILEGE_APPROVAL_REQUIRED', message: `grant for ${OWNER_ID}`, retryable: true }
        };
      }
    } as unknown as RunnerClient;
    const owner: RunnerPrincipalSelector = { kind: 'external', issuer: 'https://team.cloudflareaccess.com', subject: 'owner-subject' };
    const authInfo: AuthInfo = { token: 'opaque', clientId: 'client', scopes: [], extra: { principal: owner } };
    const server = createCloudHarnessServerFactory(runner, undefined, undefined, { dashboard: true })({ era: 'modern', authInfo } as never);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'remediation-test', version: '1.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    closers.push(async () => { await client.close(); await server.close(); });

    const result = await client.callTool({ name: 'exec_run', arguments: { workspaceId: WORKSPACE_ID, command: 'sudo true' } });
    const structured = ToolResultSchema.parse(result.structuredContent);
    expect(structured.error?.remediation).toMatchObject({ kind: 'owner_approval', dashboardUrl: '/dashboard/approvals' });
    expect(JSON.stringify(structured.error?.remediation)).not.toContain(OWNER_ID);
    const text = (result.content as Array<{ type: string; text: string }>)[0]!.text;
    expect(text).toContain('Dashboard: /dashboard/approvals');
  });

  it('gives a managed API-key session no dashboard link, since its edge host serves no Dashboard', async () => {
    const runner = {
      async call() {
        return { ok: false, message: 'approval needed', truncated: false, error: { code: 'PRIVILEGE_APPROVAL_REQUIRED', message: 'x', retryable: true } };
      }
    } as unknown as RunnerClient;
    const owner: RunnerPrincipalSelector = { kind: 'external', issuer: 'https://team.cloudflareaccess.com', subject: 'owner-subject' };
    const authInfo: AuthInfo = { token: 'opaque', clientId: 'client', scopes: [], extra: { principal: owner, apiKeyId: `apk_${'c'.repeat(24)}` } };
    const server = createCloudHarnessServerFactory(runner, undefined, undefined, { dashboard: true })({ era: 'modern', authInfo } as never);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'remediation-api-key-test', version: '1.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    closers.push(async () => { await client.close(); await server.close(); });

    const result = await client.callTool({ name: 'exec_run', arguments: { workspaceId: WORKSPACE_ID, command: 'sudo true' } });
    const structured = ToolResultSchema.parse(result.structuredContent);
    expect(structured.error?.remediation?.kind).toBe('owner_approval');
    expect(structured.error?.remediation).not.toHaveProperty('dashboardUrl');
    expect((result.content as Array<{ type: string; text: string }>)[0]!.text).not.toContain('Dashboard:');
  });
});

describe('dashboard links per session', () => {
  it('links only where the instance serves a Dashboard and the session did not come through the API-key edge', () => {
    const base: AuthInfo = { token: 'opaque', clientId: 'client', scopes: [], extra: {} };
    expect(dashboardLinksFor(true, base)).toBe(true);
    expect(dashboardLinksFor(true, undefined)).toBe(true);
    expect(dashboardLinksFor(false, base)).toBe(false);
    expect(dashboardLinksFor(undefined, base)).toBe(false);
    expect(dashboardLinksFor(true, { ...base, extra: { apiKeyId: `apk_${'c'.repeat(24)}` } })).toBe(false);
  });
});
