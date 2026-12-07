import { describe, expect, it } from 'vitest';
import {
  AgentLiveStatusDataSchema,
  AgentStatusSchema,
  AgentTerminalReasonCodeSchema,
  AlternativeHintSchema,
  APPROVAL_DASHBOARD_PATHS,
  ApprovalAgentActionDetailSchema,
  ApprovalDecidedPayloadSchema,
  ApprovalFeedRunnerRequestSchema,
  ApprovalItemIdSchema,
  ApprovalItemSchema,
  ApprovalRequestedPayloadSchema,
  approvalKindOfId,
  MCP_EVENT_DEFINITIONS,
  MCP_EVENT_NAMES,
  RemediationKindSchema,
  TOOL_SCHEMA_BY_NAME,
  ToolRemediationSchema
} from '../src/index.js';

const hex = (char: string) => char.repeat(32);
const item = {
  approvalId: `apv_${hex('a')}`,
  kind: 'agent_action',
  state: 'PENDING',
  title: 'Run npm install',
  summary: 'An agent asked to install dependencies.',
  subject: { type: 'agent', id: 'agent_x' },
  workspaceId: null,
  decidable: true,
  digest: 'b'.repeat(64),
  dashboardUrl: '/dashboard/approvals',
  createdAt: '2026-12-06T00:00:00.000Z',
  expiresAt: null,
  decidedAt: null,
  rememberable: false,
  risk: null
};

describe('unified approval item contract', () => {
  it('accepts a bounded item and rejects unknown keys and oversized text', () => {
    expect(ApprovalItemSchema.safeParse(item).success).toBe(true);
    expect(ApprovalItemSchema.safeParse({ ...item, command: 'rm -rf /' }).success).toBe(false);
    expect(ApprovalItemSchema.safeParse({ ...item, title: 'x'.repeat(201) }).success).toBe(false);
    expect(ApprovalItemSchema.safeParse({ ...item, summary: 'x'.repeat(1_001) }).success).toBe(false);
    expect(ApprovalItemSchema.safeParse({ ...item, dashboardUrl: '/dashboard/secrets' }).success).toBe(false);
    expect(ApprovalItemSchema.safeParse({ ...item, dashboardUrl: 'https://evil.example/dashboard/approvals' }).success).toBe(false);
  });

  it('accepts each source id prefix and maps it to its kind', () => {
    const ids = {
      [`pvg_${hex('1')}`]: 'privilege_grant',
      'pkp_ABCDEFGHIJKLMNOPQRSTUV': 'package_plan',
      [`apv_${hex('2')}`]: 'agent_action',
      [`oar_${hex('3')}`]: 'activation',
      [`rea_${hex('4')}`]: 'reauthorization'
    } as const;
    for (const [id, kind] of Object.entries(ids)) {
      expect(ApprovalItemIdSchema.safeParse(id).success).toBe(true);
      expect(approvalKindOfId(id)).toBe(kind);
    }
    for (const id of [`xyz_${hex('1')}`, `pvg_${hex('G')}`, `apv_${'a'.repeat(31)}`, '']) {
      expect(ApprovalItemIdSchema.safeParse(id).success).toBe(false);
      expect(approvalKindOfId(id)).toBeNull();
    }
  });

  it('links only to allowlisted dashboard pages', () => {
    for (const path of APPROVAL_DASHBOARD_PATHS) expect(path.startsWith('/dashboard/')).toBe(true);
  });

  it('requires a digest on decide and both remember fields together', () => {
    const base = { version: 1, principal: { kind: 'owner', ownerId: 'own' }, operation: 'approval_feed_decide' };
    const decide = { approvalId: item.approvalId, decision: 'approve', digest: 'c'.repeat(64) };
    expect(ApprovalFeedRunnerRequestSchema.safeParse({ ...base, input: decide }).success).toBe(true);
    expect(ApprovalFeedRunnerRequestSchema.safeParse({ ...base, input: { ...decide, digest: undefined } }).success).toBe(false);
    expect(ApprovalFeedRunnerRequestSchema.safeParse({
      ...base, input: { ...decide, remember: { expectedVersion: 0, weakeningDigest: 'd'.repeat(64) } }
    }).success).toBe(true);
    expect(ApprovalFeedRunnerRequestSchema.safeParse({
      ...base, input: { ...decide, remember: { expectedVersion: 0 } }
    }).success).toBe(false);
  });
});

describe('agent action detail', () => {
  const detail = {
    kind: 'agent_action', actionClass: 'edit', repository: 'acme/widgets', branch: null, command: [], commandTokenCount: 0,
    paths: ['src/a.ts'], pathCount: 1, payloadHash: null, diff: { files: 1, additions: 2, deletions: 1 }
  };

  it('accepts a bounded review bundle summary without content and rejects anything else in it', () => {
    const bundle = { entryCount: 1, entries: [{ path: 'src/a.ts', created: false, additions: 2, deletions: 1 }] };
    expect(ApprovalAgentActionDetailSchema.safeParse({ ...detail, bundle }).success).toBe(true);
    expect(ApprovalAgentActionDetailSchema.safeParse(detail).success).toBe(true);
    expect(ApprovalAgentActionDetailSchema.safeParse({ ...detail, bundle: { ...bundle, entries: [{ ...bundle.entries[0], content: 'x' }] } }).success).toBe(false);
    const many = Array.from({ length: 51 }, (_, index) => ({ path: `src/${index}.ts`, created: true, additions: 1, deletions: null }));
    expect(ApprovalAgentActionDetailSchema.safeParse({ ...detail, bundle: { entryCount: 51, entries: many } }).success).toBe(false);
  });
});

describe('approval events', () => {
  it('lists approval events with strict filters and payloads', () => {
    expect(MCP_EVENT_NAMES).toContain('cloudharness.approval.requested');
    expect(MCP_EVENT_NAMES).toContain('cloudharness.approval.decided');
    const requested = MCP_EVENT_DEFINITIONS.find((entry) => entry.name === 'cloudharness.approval.requested');
    expect(requested?.arguments.safeParse({ kind: 'agent_action' }).success).toBe(true);
    expect(requested?.arguments.safeParse({ kind: 'secret' }).success).toBe(false);
    const payload = {
      approvalId: item.approvalId, kind: 'agent_action', subject: item.subject, workspaceId: null,
      dashboardUrl: '/dashboard/approvals', occurredAt: '2026-12-06T00:00:00.000Z'
    };
    expect(ApprovalRequestedPayloadSchema.safeParse({ ...payload, state: 'PENDING' }).success).toBe(true);
    expect(ApprovalRequestedPayloadSchema.safeParse({ ...payload, state: 'APPROVED' }).success).toBe(false);
    expect(ApprovalDecidedPayloadSchema.safeParse({ ...payload, state: 'DENIED' }).success).toBe(true);
    expect(ApprovalDecidedPayloadSchema.safeParse({ ...payload, state: 'DENIED', command: 'x' }).success).toBe(false);
  });
});

describe('operation_wait targets', () => {
  const wait = TOOL_SCHEMA_BY_NAME.operation_wait;
  const operationId = 'op_ABCDEFGHIJKLMNOPQRSTUV';

  it('still accepts the legacy operation shape', () => {
    expect(wait.safeParse({ operationId }).success).toBe(true);
    expect(wait.parse({ operationId, timeoutMs: 5_000 })).toMatchObject({ operationId, timeoutMs: 5_000 });
  });

  it('accepts exactly one target', () => {
    expect(wait.safeParse({ approvalId: `apv_${hex('a')}` }).success).toBe(true);
    expect(wait.safeParse({ agentId: 'agent_ABCDEFGHIJKLMNOPQRSTUV' }).success).toBe(true);
    expect(wait.safeParse({}).success).toBe(false);
    expect(wait.safeParse({ operationId, approvalId: `apv_${hex('a')}` }).success).toBe(false);
    expect(wait.safeParse({ approvalId: 'not-an-id' }).success).toBe(false);
  });
});

describe('agent park statuses and hints', () => {
  it('adds the parked statuses and approval reason codes', () => {
    expect(AgentStatusSchema.options).toEqual(expect.arrayContaining(['WAITING_FOR_HUMAN', 'CONTINUED', 'RUNNING']));
    expect(AgentTerminalReasonCodeSchema.options).toEqual(expect.arrayContaining(['APPROVAL_DENIED', 'APPROVAL_EXPIRED', 'APPROVAL_STALE']));
    expect(AgentLiveStatusDataSchema.shape.pendingApprovalId.safeParse(`apv_${hex('a')}`).success).toBe(true);
    expect(AgentLiveStatusDataSchema.shape.pendingApprovalId.safeParse(`pvg_${hex('a')}`).success).toBe(false);
  });

  it('bounds the alternative hint to server codes and the approvals page', () => {
    expect(AlternativeHintSchema.safeParse({ code: 'wait_for_approval', summary: 'Wait', approvalId: `apv_${hex('a')}`, dashboardUrl: '/dashboard/approvals' }).success).toBe(true);
    expect(AlternativeHintSchema.safeParse({ code: 'shell', summary: 'x' }).success).toBe(false);
    expect(AlternativeHintSchema.safeParse({ code: 'use_argv', summary: 'x', dashboardUrl: '/dashboard/secrets' }).success).toBe(false);
    expect(AlternativeHintSchema.safeParse({ code: 'use_argv', summary: 'x', extra: 1 }).success).toBe(false);
  });

  it('adds the wait_for_approval remediation', () => {
    expect(RemediationKindSchema.options).toContain('wait_for_approval');
    expect(ToolRemediationSchema.safeParse({ kind: 'wait_for_approval', summary: 'Wait', waitApprovalId: `apv_${hex('a')}` }).success).toBe(true);
    expect(ToolRemediationSchema.safeParse({ kind: 'wait_for_approval', summary: 'Wait', waitApprovalId: 'op_x' }).success).toBe(false);
  });
});
