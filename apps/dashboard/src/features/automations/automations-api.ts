import { apiClient } from '@/lib/api-client';
import { type BffEnvelope, bffQuery } from '@/lib/bff-query';
import { ClientValidationError } from '@/lib/bff-mutation';
import type {
  AutomationConnection, AutomationDelivery, AutomationMetrics, AutomationRule, AutomationWorkflow, ConnectionHealth, DeliveryState, WorkflowDetail
} from './automations-model';

/*
 * The automations BFF (`apps/api/src/dashboard-control-router.ts`). Reads go through the query
 * cache, which only ever holds the redacted projections (no connection secret or credential is
 * ever returned by a read). A create or rotate answer carries the one-time signing secret: it is
 * handed to the caller's `onSecret` callback and never returned, so it cannot reach a cache or a
 * mutation state.
 */

const enc = encodeURIComponent;
const unwrap = <T>(body: unknown) => (body as { data: T }).data;

/** List size the classic loaders read; the BFF caps it at 200. */
export const LIST_LIMIT = 100;

export const AUTOMATION_READS = {
  connections: '/automations/connections',
  rules: '/automations/rules',
  workflows: '/automations/workflows',
  deliveries: '/automations/deliveries',
  health: '/automations/health',
  metrics: '/automations/metrics'
} as const;
export const workflowPath = (id: string) => `/automations/workflows/${enc(id)}`;

export const automationQueries = {
  connections: () => bffQuery<{ connections?: AutomationConnection[] }>(AUTOMATION_READS.connections),
  rules: () => bffQuery<{ rules?: AutomationRule[] }>(AUTOMATION_READS.rules),
  health: () => bffQuery<{ health?: ConnectionHealth[] }>(AUTOMATION_READS.health),
  workflows: (filters: { state?: string | undefined; ruleId?: string | undefined; publishState?: string | undefined }) =>
    bffQuery<{ workflows?: AutomationWorkflow[] }>(AUTOMATION_READS.workflows, { ...filters, limit: LIST_LIMIT }),
  deliveries: (filters: { connectionId?: string | undefined; state?: string | undefined }) =>
    bffQuery<{ deliveries?: AutomationDelivery[] }>(AUTOMATION_READS.deliveries, { ...filters, limit: LIST_LIMIT }),
  metrics: (windowDays: number) => bffQuery<AutomationMetrics>(AUTOMATION_READS.metrics, { windowDays })
};

/** One page of a run: receipts arrive newest first; `actionsCursor` reads the next, older page. */
export async function fetchWorkflowPage(id: string, actionsCursor: string | undefined, signal?: AbortSignal): Promise<WorkflowDetail> {
  const body = await apiClient.get<BffEnvelope<WorkflowDetail>>(workflowPath(id), { query: { actionsCursor }, ...(signal ? { signal } : {}) });
  const data = body.data;
  return { ...data, transitions: data.transitions ?? [], actions: data.actions ?? [], actionsCursor: data.actionsCursor ?? null };
}

type SecretAnswer = { connection?: AutomationConnection; secret?: unknown };

/**
 * A generated secret goes to `onSecret` once; a Linear connection that stored the owner's
 * supplied secret answers with none (`secretSource: "supplied"`), which is not an error.
 */
function takeSecret(answer: SecretAnswer, supplied: boolean, onSecret: (secret: string) => void, missing: string): AutomationConnection {
  const connection = answer.connection;
  if (!connection) throw new ClientValidationError(missing);
  if (supplied || connection.secretSource === 'supplied') return connection;
  if (typeof answer.secret !== 'string' || !answer.secret) throw new ClientValidationError(missing);
  onSecret(answer.secret);
  return connection;
}

export const automationsApi = {
  createConnection: async (body: Record<string, unknown>, onSecret: (secret: string) => void) =>
    takeSecret(unwrap<SecretAnswer>(await apiClient.request(AUTOMATION_READS.connections, { method: 'POST', body })), typeof body.signingSecret === 'string', onSecret,
      'The connection was created but its signing secret was unavailable. Rotate the secret to get a new one.'),
  rotateSecret: async (connection: AutomationConnection, signingSecret: string | undefined, onSecret: (secret: string) => void) =>
    takeSecret(unwrap<SecretAnswer>(await apiClient.request(`${AUTOMATION_READS.connections}/${enc(connection.id)}/rotate-secret`, {
      method: 'POST', body: { expectedGeneration: connection.generation, ...(signingSecret ? { signingSecret } : {}) }
    })), Boolean(signingSecret), onSecret, 'The new signing secret was unavailable. Rotate the secret again.'),
  updateConnection: (connection: AutomationConnection, fields: Record<string, unknown>) =>
    apiClient.request(`${AUTOMATION_READS.connections}/${enc(connection.id)}`, { method: 'PATCH', body: { expectedGeneration: connection.generation, ...fields } }),
  deleteConnection: (connection: AutomationConnection) =>
    apiClient.request(`${AUTOMATION_READS.connections}/${enc(connection.id)}`, { method: 'DELETE', body: { expectedGeneration: connection.generation } }),
  createRule: (body: Record<string, unknown>) => apiClient.request(AUTOMATION_READS.rules, { method: 'POST', body }),
  updateRule: (id: string, body: Record<string, unknown>) => apiClient.request(`${AUTOMATION_READS.rules}/${enc(id)}`, { method: 'PATCH', body }),
  deleteRule: (rule: AutomationRule) => apiClient.request(`${AUTOMATION_READS.rules}/${enc(rule.id)}`, { method: 'DELETE', body: { expectedGeneration: rule.generation } }),
  previewRule: async (rule: AutomationRule, sample: Record<string, unknown>) =>
    unwrap<{ matched: boolean; reason: string }>(await apiClient.request(`${AUTOMATION_READS.rules}/${enc(rule.id)}/preview`, { method: 'POST', body: { sample } })),
  cancelWorkflow: (id: string) => apiClient.request(`${workflowPath(id)}/cancel`, { method: 'POST', body: {} }),
  replayDelivery: async (delivery: Pick<AutomationDelivery, 'id' | 'state'>) =>
    unwrap<{ outcome?: string; workflowIds?: string[] }>(await apiClient.request(`${AUTOMATION_READS.deliveries}/${enc(delivery.id)}/replay`, {
      method: 'POST', body: { expectedState: delivery.state satisfies DeliveryState }
    }))
};
