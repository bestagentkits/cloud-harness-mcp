# Subagents (Pi coding-agent)

Subagents run in their own container and reach the workspace only through the
proxy tools you grant in `proxyOperations`. For commands you run yourself, see
[Execution and tasks](execution-and-tasks.md).

<!-- cloudharness-tool:agent_spawn -->
### `agent_spawn`

Spawn an owner-bound, budgeted Pi coding-agent subagent in an isolated container.

- Required: `prompt`, `idempotencyKey`, `proxyOperations`, and `profileId` unless `continueFrom` is set or the owner set a default model profile. `profileId` takes an ACTIVE profile's id (runs its current revision) or its current `activeRevisionId` from `model_profile_list` (pins that revision). A superseded revision id, a disabled profile or another principal's profile is `INVALID_INPUT` `unknown agent model profile`: re-read the profile and spawn again with a new idempotency key.
- Optional: `workspaceId`, `parentAgentId`, `ttlSeconds`, `maxOutputBytes`, `maxInputTokens`, `maxOutputTokens`, `maxCostMicros`, `repositoryContext`, `continueFrom`, `runtime`, `dependencyBootstrap`. `maxInputTokens` is cumulative: every model turn re-sends the whole conversation, so a few whole-file reads can use it up long before the cost cap. Prefer `grep_search` and ranged `files_read` (`offset`/`limit`). A `LIMIT_EXCEEDED` agent's error names the exhausted bound: `model_input_budget_exhausted` (raise `maxInputTokens`), `model_output_budget_exhausted` (raise `maxOutputTokens`) or `model_cost_budget_exhausted` (raise `maxCostMicros`), with the requested and remaining counts. `model_bound_exceeded` means one request exceeded the profile's per-request bound. Provider throttling and outages are retried inside the run within its deadline and budget; a run that still fails ends `FAILED` with `terminalReasonCode` `PROVIDER_RATE_LIMITED` or `PROVIDER_TRANSIENT`. Raising the budget does not help there: wait, or choose another model profile, then `continueFrom`. Long runs compact their conversation automatically (a `context compaction` notice in the log) once it nears the model window; each summary is charged to the same budget, so a long task still needs enough `maxInputTokens`.
- `continueFrom` starts a new agent (own ID, container, budget) that replays an ended agent's conversation before your `prompt`, when its `agent_status` reports `session.continuable`; it never resumes the old run in place. `LIMIT_EXCEEDED` on a continuation means the copied log would not fit the start record or the operator's session byte budget (durable session stores count toward it too); start a fresh agent instead. `runtime: "pi-durable"` runs the agent on the opt-in durable engine (`NOT_SUPPORTED` when the owner has not enabled it; omit `runtime` otherwise). A continuation keeps its predecessor's engine: omit `runtime` (another one is `INVALID_INPUT`). When a durable agent's `agent_status` reports `run.resumable: true` (for example after a runner crash), a `continueFrom` resumes its unfinished work before your `prompt` without redoing edits that may already have landed; a cancelled agent's leftover work is cancelled, not resumed. A durable agent whose session store is still over its cap when the run ends (it normally ends `LIMIT_EXCEEDED`) reports `session.continuable: false` and `run.resumable: false`; start a fresh agent. The same holds for a durable agent that ran before the instance upgraded its durable engine: `continueFrom` of it is `NOT_SUPPORTED`. Nothing resumes without `continueFrom`.
- `runtime: "codex"` / `"claude-code"` runs one bounded noninteractive turn of the official CLI on the agent's own lease, budget and `proxyOperations` (the CLI's own shell and file tools are off). Use it only when the owner asked for that CLI. `NOT_SUPPORTED` means the engine is off, the agent image lacks a supported CLI version, or the profile's API does not fit (Codex needs a Responses API profile, Claude Code an Anthropic Messages profile, `apiMode: "messages"`, which the default engines refuse); nothing was created, so spawn on the default engine instead. Such an agent is never continuable, and `agent_message` steering is not delivered: put the whole task in `prompt`. `agent_cancel` ends its process tree.
- `accountConnectionId` (with `runtime: "codex"` or `"claude-code"`) runs that CLI on the owner's own native subscription login instead of the Model Gateway. Pass it only when the owner named the connection; never guess or reuse another one. It is an owner opt-in exception and off by default: `FEATURE_DISABLED` means the instance did not enable it, `NOT_FOUND` that the id is not the caller's, `AUTHORIZATION_REQUIRED` that the login must be signed in again, and `DEPENDENCY_EGRESS_UNAVAILABLE` that the provider-only egress could not be attested. Nothing was created on any of these; do not retry with another connection, ask the owner or spawn without the field. The gateway's token and cost caps do not apply to such a run, and it cannot spawn mission members. Where the owner enabled runtime account admission, `accountConnectionId` may also name an API-key account from `runtime_account_list`, but only the one whose stored credential the selected `profileId` pays with. A refusal message then starts with the account reason: `REVOKED`, `AUTH_REQUIRED`, `PROVIDER_UNAVAILABLE`, `REQUEST_INVALID` (wrong runtime, or the profile pays with another credential), `QUOTA_EXHAUSTED` (wait for the reset; on a native Claude Code login it follows a run that ended `FAILED` because the plan's included usage is spent, so wait or ask the owner, never switch to another login) or `RATE_LIMITED` (the account is cooling down after the provider throttled it; retry later). `PROVIDER_UNAVAILABLE` with `UNAVAILABLE` means the provider failed repeatedly and its circuit is open; retry later rather than switching accounts. Revoking the account or its project grant cancels the agents admitted on it.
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

- Missions (need `AGENT_AUTONOMY_ENABLED`): `mission: {budget, definitionOfDone?}` on a root agent opens one shared pool (`maxCostMicros`, `maxInputTokens`, `maxOutputTokens`, `maxDurationSeconds`, `maxConcurrentChildren`). Every agent of the lineage, root included, reserves its full caps from that pool at spawn. `definitionOfDone.recipes` names owner-pinned project recipes for `agent_verify`. Give children `parentAgentId` and `isolation: "worktree"` so each edits its own linked worktree and branch; their own children share it. Size each child's caps so they fit the remaining pool. A spawn the pool, the deadline or a full concurrency slot cannot cover is `LIMIT_EXCEEDED` (wait for a child to settle on a full slot). A child asking for more operations, budget or preset than its parent is `FORBIDDEN`; a child that omits `preset` inherits its parent's. A mission holds at most 64 agents. `ship` and `continueFrom` are refused inside a mission. A worktree prevents edit collisions; it is not a security boundary. Only a passing `agent_verify` makes `agent_result` report `VERIFIED`: never report a mission verified on an agent's own word.
- Orchestrator agents: grant a preset mission member `mission_spawn` and `mission_status` (the profile's `maxProxyOperations` must list them) to let it fan out itself. `mission_spawn` takes only `prompt`, `proxyOperations`, the budget caps, `isolation` and `preset`; the runner makes the caller the parent, keeps its profile, and admits the child like your own spawn (narrowed, reserved from the pool, preset and admitted project recipes inherited or narrower, no dependency install of its own). The gate treats it as a read, so withhold `mission_spawn` at spawn when an agent must not orchestrate. Brokered spawns stop 3 levels below the root (`LIMIT_EXCEEDED`). `mission_status` shows only the caller's mission. Every call is gated and recorded by the coding broker. Agents still cannot verify, ship or remediate: call `agent_verify` yourself once the root succeeds.
- An agent that repeats the same failing tool call is steered once, then ended `LIMIT_EXCEEDED` with `terminalReasonCode` `STUCK_LOOP`; change the approach rather than respawning the same prompt.
- With the operator's Decision Plane on, a stalled run's `agent_status.supervision.advice` may suggest `continue`, `steer` or `cancel` with a `confidence` (`advisory: true`). The runner never acts on it: decide yourself, and use `agent_message` or `agent_cancel` if you agree. An `UNCLASSIFIED` `agent_result` may carry an advisory `diagnosis`; `terminalReasonCode` and `nextAction` stay authoritative.

<!-- cloudharness-example:agent_spawn
{"prompt":"Implement feature","idempotencyKey":"spawn-subagent-1234","profileId":"default","proxyOperations":["files_read","files_write","files_apply_patch"]}
-->

<!-- cloudharness-tool:agent_status -->
### `agent_status`

Read the execution state, budgets, lease and cumulative `lineageSpend` accounting, and terminal summary (including structured `terminalReasonCode`) of one coding agent.

- Required: exactly one of `agentId` or `idempotencyKey`. Optional: `workspaceId`.
- `sessionId` names the conversation: every agent of one `continueFrom` chain shares it. Keep addressing agents by `agentId`; no tool takes a `sessionId`. Decide on continuation from `continuity`, whose four claims differ: `sessionContinuable` means a `continueFrom` may continue it (a spawn can still be refused), `runResumable` that it would also resume unfinished work, and `attemptRecoverable` is always `false` (an interrupted attempt is never restored in place).
- A `codex` / `claude-code` agent also reports `runRecord`: the CLI version, adapter revision, credential mode (`api-key` or `native-subscription`) and `accountConnectionId` it ran on (`null` without an account). Use it to confirm which CLI version and account a run used.
- `commandReceipts` lists your newest (at most 20) `agent_message` and `agent_cancel` receipts for the agent with their `state`, server `createdAt`/`updatedAt` and a bounded, redacted `reason`. Read it to follow a receipt instead of re-sending a command.
- `WAITING_FOR_HUMAN` (with `pendingApprovalId`): a tool call the policy holds
  parked the agent until the owner decides on the Dashboard; nothing runs and
  no tool can approve. `CONTINUED` (with `continuedBy`): the owner approved and
  the named continuation carries the work on. A deny, expiry, or changed call
  ends it `FAILED` with `APPROVAL_DENIED`, `APPROVAL_EXPIRED`, or
  `APPROVAL_STALE`. Wait with `operation_wait({agentId})`, not by polling.
- A held file edit is not parked: the agent's call returns `ACTION_DEFERRED`
  (staged for a review bundle, not written) and it keeps working. An agent
  spawned with `ship` or `remediate` is the exception: its held edits park
  like any other call. Once it
  succeeds, its staged edits wait in one **Review bundle** on the Dashboard
  Approvals page, announced by `cloudharness.approval.requested`. Tell the
  person to review it there; nothing on disk changes until they approve, and
  no tool can approve it. Do not re-issue a deferred edit.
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
- The result's `state` is a receipt. `SENT` only means the runner wrote the message to the agent; `ACKNOWLEDGED` means the engine queued it, `APPLIED` that it reached the model. `REJECTED` never took effect (Codex and Claude Code reject every message: they run one noninteractive turn). `UNKNOWN` is unproven and is never resent. To follow a message, call `agent_message` again with the same key and payload: it returns the current state without sending again.

<!-- cloudharness-example:agent_message
{"agentId":"agent_aaaaaaaaaaaaaaaaaaaa","idempotencyKey":"msg-steer-1234","mode":"steer","message":"Please also add unit tests"}
-->

<!-- cloudharness-tool:agent_cancel -->
### `agent_cancel`

Cancel an in-flight coding agent and cascade cancellation to all its child agents.

- Required: `agentId`. Optional: `workspaceId`, `reason`.
- `receipts` lists one cancel receipt per affected agent that had a live run: `APPLIED` once it ended cancelled, `UNKNOWN` if it ended otherwise first. Cancelling again returns the same receipts.

<!-- cloudharness-example:agent_cancel
{"agentId":"agent_aaaaaaaaaaaaaaaaaaaa"}
-->

<!-- cloudharness-tool:agent_verify -->
### `agent_verify`

Run the runner-side verifier on a finished mission root. It path-checks the pending changes before committing anything, commits the checkout and each succeeded worktree child's branch to the checkout's current branch, merges them in creation order, checks the changed paths, and runs the Definition of Done recipes. Only `PASSED` keeps those commits: any other outcome resets the branch to its pre-verification head and leaves the files in the working tree.

- Required: `agentId` (the mission root), `idempotencyKey`. Optional: `workspaceId`, `remediate` (default `false`).
- The call returns the verification `RUNNING`; poll `agent_result` until `verification.state` leaves `RUNNING`. Reusing the key replays; reusing it with another `remediate` value is `CONFLICT`.
- `BLOCKED` with `code`: `ROOT_NOT_SUCCEEDED`, `MEMBERS_ACTIVE` (wait for the children), `UNKNOWN_EFFECTS`, `NO_DEFINITION_OF_DONE`, `RECIPE_NOT_APPROVED` (ask the owner to pin it), `WORKTREE_UNAVAILABLE`, `TOO_MANY_MEMBERS`, `FAILED_MEMBER_CHANGES` (a failed or cancelled child changed the shared tree; verifying again cannot clear it, so start a new mission and give children that may fail `isolation: "worktree"`), `GIT_FAILED`, or `RUNNER_RESTART` (verify again). `FAILED` (`RECIPE_FAILED`, `PATH_CHECK_FAILED`) or `CONFLICT` (`MERGE_CONFLICT`) comes with bounded evidence.
- `remediate: true` spawns one remediation child under the root when a verification fails and budget remains, at most twice per mission. Verify again after it finishes: a member that joins later marks the old verification `stale`.

<!-- cloudharness-example:agent_verify
{"agentId":"agent_aaaaaaaaaaaaaaaaaaaa","idempotencyKey":"verify-mission-1234","remediate":true}
-->

<!-- cloudharness-tool:agent_list -->
### `agent_list`

List coding agents in a workspace with bounded pagination (each entry uses the live `agent_status` projection including `lineageSpend` and `terminalReasonCode`).

- Optional: `workspaceId`, `parentAgentId`, `status`, `cursor`, `limit`.

<!-- cloudharness-example:agent_list
{"limit":50}
-->
