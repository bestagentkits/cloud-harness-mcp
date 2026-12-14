---
title: Protocol Limits & Bounds
description: Safety boundaries, truncation limits, pagination sizes, and timeouts.
---

# Protocol Limits & Bounds

To prevent unbounded memory growth and buffer overflow attacks, Cloud Harness MCP enforces deterministic bounds across all operations:

## Resource Bounds

| Surface | Limit | Configurable Env Var |
|---|---|---|
| **Max File Read Size** | 1 MiB per call (default 64 KB; the dashboard reads at most 256 KB) | `files_read.limit`, `files_read.readAll` |
| **Max Command Exec Output** | 1 MB | `exec_run` and `bash` buffer |
| **Max Artifact Size** | 16 MB | `MAX_ARTIFACT_BYTES` |
| **Total Principal Artifacts** | 128 MB | `MAX_PRINCIPAL_ARTIFACT_BYTES` |
| **Workspace Wall TTL** (default lifetime) | 900s (15 min) | `WORKSPACE_WALL_TTL_SECONDS` |
| **Maximum Requestable Lifetime** | the wall TTL (at most 86,400s) | `WORKSPACE_MAX_WALL_TTL_SECONDS`, requested with `workspace_open.ttlSeconds` |
| **Workspace Idle TTL** | 300s (5 min) | `WORKSPACE_IDLE_TTL_SECONDS` |
| **Recoverable Grace** | 3600s (60 min) | `WORKSPACE_RECOVERABLE_GRACE_SECONDS` |
| **Active Workspaces** | 3 per principal | `MAX_ACTIVE_WORKSPACES_PER_OWNER` |
| **Repositories per Workspace** | 5 (at most 20) | `MAX_WORKSPACE_REPOSITORIES` |
| **Max File List Entries** | 500 entries / page | `files_list.limit` |
| **Max Active API Keys** | 10 per identity | Hard bound |
| **Managed Package Release Size** | 512 MiB per release | `PACKAGES_MAX_RELEASE_BYTES` |
| **Managed Package Storage** | 4 GiB per owner | `PACKAGES_MAX_OWNER_BYTES` |
| **Managed Package Bindings** | 32 per owner | `PACKAGES_MAX_BINDINGS` |
| **Managed Package Build Time** | 600s per plan or apply | `PACKAGES_BUILD_TIMEOUT_MS` |
| **Managed Package Builds** | 2 concurrent, plans expire after 30 min | Hard bound |
| **Managed Package Plan Wait** | 20s inline, then poll `packages_status` with the `resolutionId` | Hard bound; keep `REQUEST_TIMEOUT_MS` above it |
| **Skill Size (Skills over MCP, ZIP import)** | 512 files and 16 MiB per skill | Hard bound |
| **`skills/list` Page Size** | 100 skills / page | Hard bound |
| **Skills over MCP Cache Hint** | `ttlMs: 30000`, `cacheScope: private` | Hard bound |
| **Active Subagents** | 4 per workspace, 8 per principal, 16 per instance | `AGENT_WORKSPACE_ACTIVE`, `AGENT_PRINCIPAL_ACTIVE`, `AGENT_GLOBAL_ACTIVE` |
| **Subagent Records per Workspace** | 1000 spawns and messages over the workspace's life | `AGENT_WORKSPACE_LIFETIME_RECORDS` |
| **Subagent Record Retention** | 7 days after a closed workspace's last agent ended, then compacted | `AGENT_RETENTION_SECONDS` |
| **Compacted Subagent Lookup** | 30 days after the agent ended, then purged | `AGENT_LOOKUP_HORIZON_SECONDS` |

The workspace TTLs, recoverable grace, and active-workspace quota can also be overridden instance-wide in Dashboard → [Settings](/dashboard/settings#workspace-limits-lifecycle), which takes precedence over the runner variable. TTL and grace changes apply only to workspaces opened afterwards.

The subagent limits are runner variables only. The full set, with the retained row and byte caps, is listed in [Environment Variables](/reference/environment-variables).

## Agent model budgets

Every `agent_spawn` model request goes through the Model Gateway. Before sending a request, the gateway reserves the worst case the request can cost from the agent's token and cost caps:

- **Input** is reserved per request byte. Each image, audio, video, or file part also adds a fixed surcharge, because a small image can cost more tokens than its bytes.
- **Output** is reserved at the output cap the gateway sends upstream. The cap is lowered to what the remaining cost budget can pay for. Reasoning tokens count as output.
- When the response ends, the gateway charges the usage the provider reported, including cache reads, cache writes, reasoning, and long-context price tiers. It never charges less than a cost the provider reports. Unused reservation is refunded. A request that fails, is cancelled, or reports no usage is charged its full reservation.

A request that the agent's remaining lease cannot cover is refused with HTTP 429 and a code that names the exhausted bound, so you know which limit to raise:

| Code | Exhausted bound | Recovery |
| --- | --- | --- |
| `model_input_budget_exhausted` | Cumulative `maxInputTokens`. Every turn re-sends the whole conversation, so large reads use it up quickly. | Raise `maxInputTokens` up to the profile limit, or read ranges with `grep_search` and `files_read` `offset`/`limit` instead of whole files. |
| `model_output_budget_exhausted` | Cumulative `maxOutputTokens`. | Raise `maxOutputTokens`. |
| `model_cost_budget_exhausted` | `maxCostMicros`. | Raise `maxCostMicros` or use a cheaper profile. |

The error body carries `dimension` (`input_tokens`, `output_tokens` or `cost`), `requested`, `remaining`, `limit` and `used` next to `code`, and the message repeats the counts. `limit` is the lease's bound for that dimension and `used` is what it had already reserved when the refusal happened, so `used + remaining === limit` and a caller can tell raising the bound from narrowing its requests without guessing from `remaining` alone. A single request larger than the profile's per-request input bound is a bound, not an exhausted lease, and is refused with `413 model_bound_exceeded`. The agent ends as `LIMIT_EXCEEDED`, and its error names the code. A streamed response whose reported output passes the reserved output cap is cut off: the gateway forwards the usage event that crossed the cap, then ends the stream with an SSE error event carrying `model_bound_exceeded`. All figures are gateway estimates, not a provider invoice. The exact reservation rules, surcharge, and pricing are owned by [`apps/model-gateway/src/budget.ts`](https://github.com/bestagentkits/cloud-harness-mcp/blob/main/apps/model-gateway/src/budget.ts).

These lease refusals carry no `Retry-After`, because waiting does not refill a lease. A `429` or `503` from the provider itself, such as its own rate limit, reaches the agent with its body unchanged and with the provider's `Retry-After` when that is a delay in seconds or an HTTP date, so the agent's runtime can tell a provider rate limit it should wait out from an exhausted lease it should not retry. The gateway also marks every error response with `x-should-retry`: `true` only for a provider `429`, `502` or `503` and for a provider connection that failed before any response, `false` for its own refusals (an exhausted lease, `model_bound_exceeded`, a malformed request) and every other provider error. The agent retries only what is marked `true`, a few times per request, with the waits for one request within half of the agent's deadline; each attempt is reserved and charged like any other request, and a failed attempt keeps its reservation. When those retries are spent the agent ends `FAILED` with `terminalReasonCode` `PROVIDER_RATE_LIMITED` or `PROVIDER_TRANSIENT`, not `LIMIT_EXCEEDED`.

An agent is told a context window no larger than one request the gateway accepts: the input share is the smaller of the profile's per-request input bound and the agent's `maxInputTokens`, at four request bytes per token, and the output cap is bounded by `maxOutputTokens` and the profile. A saved profile whose model the model catalog knows is narrowed further to that model's own limits. When a long conversation passes three quarters of that window, the agent summarises its older turns and keeps going; the summary is a normal model request charged against the same lease, and the agent log shows `context compaction` notices. If the lease cannot cover it, the agent ends `LIMIT_EXCEEDED` like any other budget refusal.
