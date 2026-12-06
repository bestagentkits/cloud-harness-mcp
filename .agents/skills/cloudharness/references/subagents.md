# Subagents (Pi coding-agent)

Subagents run in their own container and reach the workspace only through the
proxy tools you grant in `proxyOperations`. For commands you run yourself, see
[Execution and tasks](execution-and-tasks.md).

<!-- cloudharness-tool:agent_spawn -->
### `agent_spawn`

Spawn an owner-bound, budgeted Pi coding-agent subagent in an isolated container.

- Required: `prompt`, `idempotencyKey`, `proxyOperations`, and `profileId` unless `continueFrom` is set or the owner set a default model profile.
- Optional: `workspaceId`, `parentAgentId`, `ttlSeconds`, `maxOutputBytes`, `maxInputTokens`, `maxOutputTokens`, `maxCostMicros`, `repositoryContext`, `continueFrom`, `runtime`, `dependencyBootstrap`. `maxInputTokens` is cumulative: every model turn re-sends the whole conversation, so a few whole-file reads can use it up long before the cost cap. Prefer `grep_search` and ranged `files_read` (`offset`/`limit`). A `LIMIT_EXCEEDED` agent's error names the exhausted bound: `model_input_budget_exhausted` (raise `maxInputTokens`), `model_output_budget_exhausted` (raise `maxOutputTokens`) or `model_cost_budget_exhausted` (raise `maxCostMicros`), with the requested and remaining counts. `model_bound_exceeded` means one request exceeded the profile's per-request bound. Provider throttling and outages are retried inside the run within its deadline and budget; a run that still fails ends `FAILED` with `terminalReasonCode` `PROVIDER_RATE_LIMITED` or `PROVIDER_TRANSIENT`. Raising the budget does not help there: wait, or choose another model profile, then `continueFrom`. Long runs compact their conversation automatically (a `context compaction` notice in the log) once it nears the model window; each summary is charged to the same budget, so a long task still needs enough `maxInputTokens`.
- `continueFrom` starts a new agent (own ID, container, budget) that replays an ended agent's conversation before your `prompt`, when its `agent_status` reports `session.continuable`; it never resumes the old run in place. `LIMIT_EXCEEDED` on a continuation means the copied log would not fit the start record or the operator's session byte budget (durable session stores count toward it too); start a fresh agent instead. `runtime: "pi-durable"` runs the agent on the opt-in durable engine (`NOT_SUPPORTED` when the owner has not enabled it; omit `runtime` otherwise). A continuation keeps its predecessor's engine: omit `runtime` (another one is `INVALID_INPUT`). When a durable agent's `agent_status` reports `run.resumable: true` (for example after a runner crash), a `continueFrom` resumes its unfinished work before your `prompt` without redoing edits that may already have landed; a cancelled agent's leftover work is cancelled, not resumed. A durable agent whose session store is still over its cap when the run ends (it normally ends `LIMIT_EXCEEDED`) reports `session.continuable: false` and `run.resumable: false`; start a fresh agent. Nothing resumes without `continueFrom`.
- A continuation runs on the earlier agent's profile: omit `profileId` (another one is `INVALID_INPUT`). Each agent is continued once (`CONFLICT` names the successor); `NOT_SUPPORTED` means persistence is off, so restate the context in `prompt`. A continuation never repeats earlier workspace edits: a repeated tool call gets the recorded result, and a call the earlier run left unanswered is closed with its settled outcome (applied, rejected, `EFFECT_NOT_APPLIED`, or `EFFECT_UNKNOWN`) instead of a bare interruption. The exception is a cancelled durable agent: its unfinished calls are aborted without an outcome, so check the workspace before continuing it. If the agent reports `EFFECT_UNKNOWN`, inspect the named paths before asking it to redo the work.
- Network: an agent never gets egress. On a `network-none` workspace its tools run in the executor; on a `dependency-access` workspace they run in a network-disabled sandbox on the same checkout, without runtime secrets (no `GH_TOKEN`), so publish with the brokered Git tools. There, `dependencyBootstrap` first installs dependencies before any lease: `auto` (default) runs `npm ci --ignore-scripts` when `package-lock.json` exists, `lockfile` requires it, `none` skips. Only registry tarballs with sha512 integrity are admitted, npm ignores the repository's `.npmrc`, and an `npm-shrinkwrap.json` is refused (`CONFLICT`). While another agent of the workspace runs, a new spawn reuses its install (`skipped`); the sandbox is removed when the last agent ends. An unattested firewall (`DEPENDENCY_EGRESS_UNAVAILABLE`), a refused lockfile or a failed install ends the agent `FAILED` with `dependency bootstrap failed: ...`; retry with `dependencyBootstrap: "none"` and a new key if the agent can work without them. `lockfile` on `network-none` is `INVALID_INPUT`. The `dependency_bootstrap` event in `agent_logs` records the outcome.
- The agent's first message automatically carries the workspace's applicable
  repository guidance (for example `AGENTS.md`, `REVIEW.md`, `DESIGN.md`) in a
  delimited untrusted block before your verbatim task, so do not paste those
  files into `prompt`. Choose `repositoryContext` to match the guidance family
  the agent should follow (`codex` when omitted, or `claude`, `cursor`,
  `aider`, `all`); pass `none` to send the task alone.
- A `repository_context` event in `agent_logs` lists the injected and skipped
  paths and digests, never content. If guidance cannot be scanned the agent
  ends `FAILED` with an "agent bootstrap failed" reason: retry, or spawn again
  with `repositoryContext: "none"` and a new idempotency key.
- If the owner set an aggregate model spend policy (daily or monthly, for the
  principal or one model profile), the spawn reserves its whole
  `maxCostMicros` against it until the agent ends. A spawn that would exceed a
  policy fails with `LIMIT_EXCEEDED` (429, not retryable) and creates no
  agent; the message names the policy and the headroom left. Lower
  `maxCostMicros`, or wait for running agents to finish, before retrying; a
  refused spawn records nothing, so its idempotency key can be reused.
  Aggregate spend is an estimate, not provider billing, and per-run caps are
  unchanged. No MCP tool reads or changes policies: ask the owner to adjust
  one in the dashboard rather than looking for a tool.

<!-- cloudharness-example:agent_spawn
{"prompt":"Implement feature","idempotencyKey":"spawn-subagent-1234","profileId":"default","proxyOperations":["files_read","files_write","files_apply_patch"]}
-->

<!-- cloudharness-tool:agent_status -->
### `agent_status`

Read the execution state, budgets, lease and cumulative `lineageSpend` accounting, and terminal summary (including structured `terminalReasonCode`) of one coding agent.

- Required: exactly one of `agentId` or `idempotencyKey`. Optional: `workspaceId`.
- `WAITING_FOR_HUMAN` (with `pendingApprovalId`): a tool call the policy holds
  parked the agent until the owner decides on the Dashboard; nothing runs and
  no tool can approve. `CONTINUED` (with `continuedBy`): the owner approved and
  the named continuation carries the work on. A deny, expiry, or changed call
  ends it `FAILED` with `APPROVAL_DENIED`, `APPROVAL_EXPIRED`, or
  `APPROVAL_STALE`. Wait with `operation_wait({agentId})`, not by polling.
<!-- cloudharness-example:agent_status
{"agentId":"agent_aaaaaaaaaaaaaaaaaaaa"}
-->

<!-- cloudharness-tool:agent_logs -->
### `agent_logs`

Read bounded streaming diagnostic and tool events from one coding agent.

- Required: `agentId`. Optional: `workspaceId`, `cursor`, `limitBytes`.

<!-- cloudharness-example:agent_logs
{"agentId":"agent_aaaaaaaaaaaaaaaaaaaa","cursor":"0","limitBytes":65536}
-->

<!-- cloudharness-tool:agent_message -->
### `agent_message`

Send an idempotent steering or follow-up message to a running coding agent.

- Required: `agentId`, `idempotencyKey`, `mode` (`steer` or `followUp`), `message`. Optional: `workspaceId`.

<!-- cloudharness-example:agent_message
{"agentId":"agent_aaaaaaaaaaaaaaaaaaaa","idempotencyKey":"msg-steer-1234","mode":"steer","message":"Please also add unit tests"}
-->

<!-- cloudharness-tool:agent_cancel -->
### `agent_cancel`

Cancel an in-flight coding agent and cascade cancellation to all its child agents.

- Required: `agentId`. Optional: `workspaceId`, `reason`.

<!-- cloudharness-example:agent_cancel
{"agentId":"agent_aaaaaaaaaaaaaaaaaaaa"}
-->

<!-- cloudharness-tool:agent_list -->
### `agent_list`

List coding agents in a workspace with bounded pagination (each entry uses the live `agent_status` projection including `lineageSpend` and `terminalReasonCode`).

- Optional: `workspaceId`, `parentAgentId`, `status`, `cursor`, `limit`.

<!-- cloudharness-example:agent_list
{"limit":50}
-->
