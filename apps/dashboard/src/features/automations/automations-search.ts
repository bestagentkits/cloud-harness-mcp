import { exact, matching, oneOf } from '@/lib/search-params';

/*
 * The Automations routes' search params. Route files stay in the initial bundle, so this
 * module holds only the lists and validators they need; the pages import the rest from
 * `automations-model.ts` inside their lazy chunks.
 */

export type WorkflowState = 'QUEUED' | 'STARTING' | 'RUNNING' | 'WAITING_FOR_HUMAN' | 'COMPLETED' | 'FAILED' | 'CANCELLED' | 'EXPIRED';
export type DeliveryState = 'RECEIVED' | 'PROCESSED' | 'IGNORED' | 'QUARANTINED';
export type PublishState = 'NONE' | 'PENDING' | 'DELIVERED' | 'FAILED';

export const WORKFLOW_STATES: readonly WorkflowState[] = ['QUEUED', 'STARTING', 'RUNNING', 'WAITING_FOR_HUMAN', 'COMPLETED', 'FAILED', 'CANCELLED', 'EXPIRED'];
export const DELIVERY_STATES: readonly DeliveryState[] = ['RECEIVED', 'PROCESSED', 'IGNORED', 'QUARANTINED'];
export const PUBLISH_STATES: readonly PublishState[] = ['NONE', 'PENDING', 'DELIVERED', 'FAILED'];
export const METRICS_WINDOWS = [1, 7, 30] as const;
export type MetricsWindow = (typeof METRICS_WINDOWS)[number];

const RULE_ID = /^arl_[a-f0-9]{32}$/;
const CONNECTION_ID = /^whc_[a-f0-9]{32}$/;
export const WORKFLOW_ID = /^wfl_[a-f0-9]{32}$/;

type Raw = Record<string, unknown>;

/** `/automations`: the classic runs filters (`state`, `ruleId`, `publishState`). */
export const runsSearch = (raw: Raw) => exact({
  state: oneOf(raw, 'state', WORKFLOW_STATES),
  ruleId: matching(raw, 'ruleId', RULE_ID),
  publishState: oneOf(raw, 'publishState', PUBLISH_STATES)
});

/** `/automations/deliveries`: the classic filters (`connectionId`, `state`). */
export const deliveriesSearch = (raw: Raw) => exact({
  connectionId: matching(raw, 'connectionId', CONNECTION_ID),
  state: oneOf(raw, 'state', DELIVERY_STATES)
});

/** `/automations/metrics`: `windowDays` is 1, 7 or 30; anything else reads the default week. */
export function metricsSearch(raw: Raw): { windowDays?: MetricsWindow | undefined } {
  const days = Number(raw.windowDays);
  return exact({ windowDays: (METRICS_WINDOWS as readonly number[]).includes(days) ? (days as MetricsWindow) : undefined });
}
