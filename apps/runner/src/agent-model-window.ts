/**
 * The context window and output cap an agent's runtime is told for its model.
 *
 * The runtime compacts its conversation against this window, so the window must never promise
 * more than the model gateway will accept and charge for one request. The gateway estimates a
 * request's input as one token per body byte and refuses a request past the profile's
 * per-request input bound or the lease's input budget, while the runtime counts real tokens.
 * At `GATEWAY_BYTES_PER_TOKEN` request bytes per token, the input the gateway accepts is the
 * smaller byte bound divided by that ratio. A model the cached catalog knows narrows the window
 * further to the model's own context window and output limit; the catalog never widens it.
 */

/** Request body bytes per model token assumed when sizing the window against the gateway's byte estimate. */
export const GATEWAY_BYTES_PER_TOKEN = 4;
/** The start-record schema's upper bound on a context window. */
export const MAX_CONTEXT_WINDOW_TOKENS = 2_000_000;

export interface AgentModelWindowInput {
  /** Per-request input bound of the profile, in the gateway's byte-estimated tokens. */
  readonly profileMaxInputTokens: number;
  readonly profileMaxOutputTokens: number;
  /** The agent's cumulative lease budget. */
  readonly budgetMaxInputTokens: number;
  readonly budgetMaxOutputTokens: number;
  /** The cached catalog's limits for the model, when it knows them. */
  readonly catalog?: { readonly contextWindow: number | null; readonly maxOutputTokens: number | null } | undefined;
}

export interface AgentModelWindow {
  readonly contextWindow: number;
  readonly maxTokens: number;
}

function positive(value: number | null | undefined): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
}

export function agentModelWindow(input: AgentModelWindowInput): AgentModelWindow {
  const gatewayInputBytes = Math.min(input.profileMaxInputTokens, input.budgetMaxInputTokens);
  const inputTokens = Math.max(1, Math.floor(gatewayInputBytes / GATEWAY_BYTES_PER_TOKEN));
  const catalogOutput = positive(input.catalog?.maxOutputTokens);
  let maxTokens = Math.max(1, Math.min(
    input.budgetMaxOutputTokens,
    input.profileMaxOutputTokens,
    catalogOutput ?? Number.POSITIVE_INFINITY
  ));
  const catalogWindow = positive(input.catalog?.contextWindow);
  const contextWindow = Math.max(2, Math.min(
    MAX_CONTEXT_WINDOW_TOKENS,
    inputTokens + maxTokens,
    catalogWindow ?? Number.POSITIVE_INFINITY
  ));
  // A catalog window smaller than input plus output keeps the conversation its input share, up to half the window.
  const inputRoom = Math.min(inputTokens, Math.floor(contextWindow / 2));
  if (contextWindow - maxTokens < inputRoom) maxTokens = contextWindow - inputRoom;
  return { contextWindow, maxTokens: Math.max(1, maxTokens) };
}
