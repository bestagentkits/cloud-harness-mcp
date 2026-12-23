# Coding agents

Part of the [MCP usage and tool semantics](../mcp-api.md).

## Coding-agent operations

The six `agent_*` tools run a bounded Pi coding session against an existing
workspace. An agent never gets network access: on a `network-none` workspace
its tools run in the executor, and on a `dependency-access` workspace they run
in a network-disabled sibling sandbox after a lockfile-only install (see
`dependencyBootstrap` below and
[ADR 0012](../adr/0012-two-phase-dependency-bootstrap.md)). Their exact input limits and result shapes
are the executable `TOOL_SCHEMA_BY_NAME` and `Agent*DataSchema` definitions in
[`packages/contracts/src/tool-schemas.ts`](../../packages/contracts/src/tool-schemas.ts)
and
[`packages/contracts/src/runner-api.ts`](../../packages/contracts/src/runner-api.ts).
Agent calls themselves do not refresh the parent workspace idle TTL, but a
running agent keeps it alive (see the lease heartbeat under workspace lifecycle).

- `agent_spawn` durably reserves the prompt, budgets, profile, parent, and
  requested proxy-tool subset before launch. Its result is an acknowledgement
  with an opaque ID, generation, status, and replay flag—not prompt
  completion.
  `profileId` names an ACTIVE model profile of the caller by its profile id,
  which runs the profile's current revision, or by that revision's id
  (`activeRevisionId` in `model_profile_list`), which pins the run to that
  revision: once the profile is edited or disabled, a spawn naming a
  superseded revision is refused with `INVALID_INPUT` (`unknown agent model
  profile`) instead of running a different revision.
  The proxy-tool enum also lists the brokered operations `exec_run`,
  `git_status`, `git_diff`, `files_write_batch`, `git_log`, `github_read`,
  `mission_spawn` and `mission_status`, and a profile's `maxProxyOperations` may hold every entry of the enum, so an
  owner can build a profile for coding automations. The brokered operations
  are granted to an agent a coding automation starts and to an interactive
  agent spawned with a capability `preset`; in both cases the coding broker decides each call
  ([security model](../security/agent-policies.md#capability-presets-and-interactive-agents)).
  An MCP client that requests them without a `preset` is refused with
  `FORBIDDEN` (403, not retryable) before any agent exists.
- `agent_spawn.preset` (optional: `research`, `safe-coding`, `ship-pr` or
  `full-autonomy`) binds the agent to the owner's pinned Global and Project
  execution policy. It must be at or below the preset the owner bound to that
  policy on the Dashboard; a wider preset, no bound preset, agent policies or
  coding off (`AGENT_POLICIES_ENABLED`, `AGENT_CODING_ENABLED`), a workspace
  that is not exactly one GitHub checkout, an inactive environment project, or
  a gate refusal under the policy budget's concurrency limit is `FORBIDDEN`
  before any agent exists. The project is the workspace environment's (the
  global policy alone applies to a workspace without an environment); the
  prompt, repository files and tool inputs never select a preset, project or
  revision. Each brokered call then writes a coding action receipt and a trace
  span, and a policy edit, a new workspace generation, the kill switch or an
  exhausted budget stops the next one. Without `preset` the spawn is unchanged.
- `agent_spawn.ship` (optional, `{verifyCommand, baseBranch}`) asks the runner
  to publish the agent's change once the agent succeeds. It needs preset
  `ship-pr` or `full-autonomy` (otherwise `FORBIDDEN`), and a verify command
  the policy would refuse is `FORBIDDEN` at spawn. The checkout's HEAD must be
  exactly the remote `baseBranch` commit; the runner then verifies, commits as
  the runner identity, pushes a new `agent/preset-<run>` branch create-only and
  opens a pull request against `baseBranch`, each step decided by the policy
  gate and recorded as a receipt. A step the policy holds for approval, a
  failed verify, a moved HEAD or a failed agent ends the run without
  publishing. A `ship-pr` run never merges. A `full-autonomy` run then enters
  the `MERGE` phase. It merges its pull request only when all of these hold
  ([ADR 0011](../adr/0011-full-autonomy-auto-merge.md)):
  - the Project has the `autoMerge` opt-in;
  - the base branch is protected and requires checks;
  - every required check is green on the exact head commit, from the GitHub
    App the protection names, if it names one;
  - no review requests changes;
  - unless the opt-in sets `requireApprovingReview: false`, another identity
    has approved the head commit.

  Otherwise it ends `FAILED` with a `MERGE_*` code or
  `ACTION_DENIED:AUTO_MERGE_NOT_ENABLED`, and the pull request stays open. A
  pull request that enters a merge queue completes the run with `errorCode`
  `MERGE_QUEUED` and no `mergeCommitSha`. `agent_status.governedRun` reports
  a preset agent's run: `state`, the publish `phase`, `branch`, `commitSha`,
  `prNumber`, `prUrl`, `mergeCommitSha` (null unless the run merged and GitHub
  reported the merge commit) and the `errorCode` that ended it
  (`BASE_UNVERIFIED`, `CODING_AGENT_FAILED:<status>`, `CODING_VERIFY_FAILED`,
  `HEAD_MOVED`, `ACTION_DENIED:<reason>`, the `MERGE_*` codes and the other
  coding codes).
  When the owner has set an aggregate model spend policy (daily or monthly,
  for the principal or for one model profile) or configured
  `AGENT_MAX_COST_MICROS_PER_LINEAGE`, the spawn also reserves its
  whole `maxCostMicros` against those bounds inside the spawn transaction. A
  lineage spans the root agent, its `continueFrom` continuations, and its
  delegated `parentAgentId` children (passing a `parentAgentId` and
  `continueFrom` from different lineages is refused with `INVALID_INPUT`), so
  continuations and child agents never reset cumulative spend. A spawn that
  would take any applicable
  policy or lineage ceiling over its limit is refused with `LIMIT_EXCEEDED` (429, not
  retryable: an unchanged retry right away fails the same way) before any
  agent exists. The message names the policy and the remaining headroom, so
  lower `maxCostMicros` or wait for open runs to settle. Aggregate spend is
  an estimate, not provider billing: a run counts entirely in the UTC window
  it was admitted in, so spend near a window boundary can exceed one
  window's limit. Per-run caps are unchanged, and a replayed spawn never
  reserves twice. `model_spend_summary` reads the policies and the estimated
  spend in each window; no MCP tool changes them. The owner manages them
  through the dashboard routes described in
  [Models & Budgets](../../docs-site/dashboard/models.md#spend-policies).
- `agent_spawn.remediate` (optional, `{runId}`; `AGENT_REMEDIATION_ENABLED`)
  starts a remediation run that fixes failed checks or a requested-changes
  review on the pull request an earlier `ship` run opened. It needs preset
  `ship-pr` or `full-autonomy` and excludes `ship` (`FORBIDDEN` and
  `INVALID_INPUT` otherwise). `runId` is the ship run's `governedRun.runId`
  (or a remediation run's, which resolves to the same ship run). The caller
  names nothing else: the branch, the commit to move from, the verify command,
  the base branch and the pull request come from the runner's lease of that
  ship run, recorded when its pull request opened. The spawn is `FORBIDDEN`
  before any agent exists, with the code at the start of the message, when:
  - remediation is off (`REMEDIATION_DISABLED`);
  - the run did not open a pull request from a branch of this workspace,
    repository and project (`LEASE_NOT_OWNED`);
  - its pull request merged, or entered a merge queue through the run's merge
    step (`LEASE_STALE`);
  - another remediation run of it is still running (`REMEDIATION_BUSY`);
  - `AGENT_REMEDIATION_MAX_ATTEMPTS` runs were already admitted for it
    (`REMEDIATION_LIMIT`; failed attempts count);
  - the policy gate would not allow `update_branch` under the preset now
    (`ACTION_DENIED`).

  The checkout's HEAD, the remote branch and the head of the still-open pull
  request must all be the leased commit (`LEASE_STALE` otherwise; a pull
  request merged or closed on GitHub also closes the lease). Once the agent succeeds, the runner
  re-runs the verify command and commits on top of that commit. It then pushes
  with a compare-and-swap from the leased commit (`update_push` receipt, gate
  class `update_branch`), never a force push. A branch moved by anyone else
  fails the run with `LEASE_STALE` and is left as it is, and a replay after a
  lost answer never pushes twice. The run completes on the same pull request.
  A `full-autonomy` remediation run then enters the same `MERGE` phase.
  `governedRun.remediation` reports `{runId, attempt, maxAttempts}` for a
  remediation run. CI logs and review comments are the agent's input only:
  they never select the branch, the commit or the verify command.
- `dependencyBootstrap` (optional, no default in the schema, so an omitted
  value keeps the idempotency payload unchanged) controls the first phase on a
  `dependency-access` workspace. The runner treats an omitted value as `auto`,
  which installs the checkout's `package-lock.json` when there is one and
  skips the install otherwise; `lockfile` requires the lockfile; `none`
  installs nothing. The install runs before any model lease: the lockfile must
  contain only registry tarballs with sha512 integrity, and `npm ci
  --ignore-scripts` runs in a one-shot helper that receives the checkout and no
  secret. The egress path is attested first, so an unattested workspace fails
  with `DEPENDENCY_EGRESS_UNAVAILABLE` before the lockfile is read. The helper
  installs from a private staged copy holding only `package.json` and the
  admitted `package-lock.json`, with empty npm user and global configs, so the
  checkout's `.npmrc` and any other file do not steer npm; a checkout with an
  `npm-shrinkwrap.json` is refused with `CONFLICT` (pass `none` to skip the
  install). While another agent of the workspace is running, a spawn reuses
  the install already in place instead of re-running it under that agent's
  tools, and a spawn that arrives during another spawn's install waits for it
  and reuses its result (`skipped` with the reason in the event). The sandbox
  is removed when the workspace's last active agent ends. An unattested egress path fails the agent with
  `DEPENDENCY_EGRESS_UNAVAILABLE`; a refused lockfile, a failed install, or a
  sandbox Docker does not report as network-disabled fails it too, with a
  terminal reason starting `dependency bootstrap failed`. Nothing falls back
  to the networked executor. A `dependency_bootstrap` event in `agent_logs`
  records the mode and whether the install ran (`installed` with a package
  count, or `skipped` with a reason). Agent commands on such a workspace see no
  runtime secret, including `GH_TOKEN`. `lockfile` on a `network-none`
  workspace is `INVALID_INPUT`.
- `agent_status` accepts exactly one of the agent ID or spawn idempotency key.
  While full state is retained, it reports lineage, configured policy and
  budgets, usage, timestamps, terminal reason, `terminalReasonCode`, and
  `outcomeUnknown`. `terminalReasonCode` is the runner's structured read-time
  classification of `terminalReason` (`AgentTerminalReasonCodeSchema` in
  [`packages/contracts/src/runner-api.ts`](../../packages/contracts/src/runner-api.ts),
  owned by `classifyTerminalReason` in
  [`apps/runner/src/agent-manager.ts`](../../apps/runner/src/agent-manager.ts)):
  `null` while non-terminal, on `SUCCEEDED`, or when no reason is recorded, and
  `UNCLASSIFIED` for runtime/provider errors or custom cancel text that the
  runner cannot classify honestly at read time. A model request that fails
  before any response arrives (a transport error, or a provider 429, 502 or 503
  that the model gateway marks `x-should-retry: true`) is retried a bounded
  number of times with jittered backoff, honouring `Retry-After`; the retry
  waits of each request stay within half of the agent's deadline (a bound per
  request, not for the whole run), and a longer `Retry-After` fails the
  request at once. Each attempt is a separate
  gateway request that reserves and settles against the same lease, so retries
  never escape the hard budget; a failed attempt keeps its whole reservation. A gateway budget refusal or bound is marked
  `x-should-retry: false` and is never retried. When retries are spent, the run
  ends `FAILED` with `terminalReasonCode` `PROVIDER_RATE_LIMITED` (provider
  throttling) or `PROVIDER_TRANSIENT` (provider unavailable, transport failure
  or request timeout), never `LIMIT_EXCEEDED`; the policy is owned by
  [`apps/agent-runtime/src/session-policy.ts`](../../apps/agent-runtime/src/session-policy.ts).
  The runner tells the agent a model window no larger than one request the
  gateway accepts: the gateway counts one input token per request byte, so the
  window's input share is the smaller of the profile's per-request input bound
  and the agent's `maxInputTokens`, divided by four bytes per token, plus an
  output cap no larger than `maxOutputTokens` or the profile's output bound. For
  a saved profile whose model the cached model catalog knows, the catalog's
  context window and output limit narrow it further, never widen it (owner:
  [`apps/runner/src/agent-model-window.ts`](../../apps/runner/src/agent-model-window.ts)).
  When the conversation passes three quarters of the window's input room, the
  agent summarises its older turns and keeps the recent ones (auto-compaction;
  it stays off when the input room is under 4,096 tokens). The summarising call
  is an ordinary gateway request on the same lease, reserved, charged and
  refused like any other, and the agent's log shows `context compaction`
  notices; a refused summary ends the run `LIMIT_EXCEEDED` as any other budget
  refusal does.
  A saved profile may opt in to model thinking (`thinkingLevel`: `minimal`,
  `low`, `medium` or `high`; absent means `off`) and to image input
  (`imageInput: true`). The start record carries the thinking level, and
  reasoning tokens are charged by the gateway as output against the same
  `maxOutputTokens` and `maxCostMicros`. Image input reaches the agent only when
  the cached model catalog reports vision for the model, and the gateway
  reserves its fixed per-image input charge against the lease before the
  request is sent. No agent tool returns images today and an agent has no
  other image source, so the opt-in has no effect yet; it only permits images
  once a source exists.
  It also
  reports `lease`, the gateway lease accounting the runner enforces: its
  `state` (`reserved`, `issuing`, `settled`, `unreconciled` or `released`),
  `reservedMicros`, `chargedMicros`, the settlement's token dimensions
  (`prompt`, `cacheRead`, `cacheWrite`, `output`, `reasoning`, null until the
  gateway's frozen settlement records them) and `settledAt`. `usage` reports
  what the provider billed; `lease` reports the bound a gateway refusal actually
  compares against, so an exhausted lease bound is distinguishable from an
  exhausted provider credit. `lease` is null when the ledger holds no row for
  the agent's lease. `lineageSpend` reports the cumulative estimated spend
  across the agent's lineage (`lineageRootId`, `settledMicros`,
  `reservedMicros`, `unreconciledMicros`, `committedMicros`, plus `limitMicros`
  and `remainingMicros` when `AGENT_MAX_COST_MICROS_PER_LINEAGE` is configured;
  null when the ledger holds no row for the lease).
  `SPAWNING`, `RUNNING`, `CANCELLING`, and `WAITING_FOR_HUMAN` are
  nonterminal; `SUCCEEDED`, `FAILED`, `CANCELLED`, `TIMED_OUT`,
  `LIMIT_EXCEEDED`, `INTERRUPTED`, and `CONTINUED` are terminal.
  `WAITING_FOR_HUMAN` (with `pendingApprovalId`) and `CONTINUED` (with
  `continuedBy`) are the additive statuses of an agent parked on an owner
  approval; see [Owner approvals and waits](approvals-events-and-automations.md#owner-approvals-and-waits). `LIMIT_EXCEEDED` means a harness limit stopped the run, for
  example its output, event, or tool-result byte bounds, its per-agent record
  budget (a run that reports more `usage` records than `AGENT_MAX_LOG_EVENTS`
  ends `LIMIT_EXCEEDED` and further usage records are dropped, while its
  terminal record still reconciles cumulative usage once), a model turn that
  stopped at its output token cap, or a Model Gateway budget refusal or request
  bound recognised by the gateway's own error code. A run the provider
  throttled or rejected (a provider 429, rate limit, quota, or provider 413)
  ends `FAILED`, because no harness limit can be raised to fix it.
- `agent_spawn.mission` (optional, root agents only, needs
  `AGENT_AUTONOMY_ENABLED`, otherwise `NOT_SUPPORTED`) makes the root a
  mission ([ADR 0013](../adr/0013-mission-fan-out-and-runner-verification.md)).
  `mission.budget` is one pool of cost, input and output tokens, a wall-clock
  `maxDurationSeconds` and `maxConcurrentChildren` (agents other than the
  root that may run at once). Every agent of the lineage, root included,
  reserves its whole caps out of that pool in the spawn transaction and
  settles once, charged at most its reservation, when it ends. A spawn the
  pool, the concurrency limit or the deadline cannot cover is `LIMIT_EXCEEDED`
  before any agent exists (a full concurrency slot is retryable). A child of
  a mission can never be granted a proxy operation, budget or capability
  preset beyond its parent's (`FORBIDDEN`); a child that names no `preset`
  runs under its parent's. A mission holds at most
  `AGENT_MISSION_LIMITS.maxReconciledMembers` agents, root included
  (`LIMIT_EXCEEDED`). `ship` and `continueFrom` are
  refused inside a mission (`INVALID_INPUT`); `agent_verify` decides its
  outcome. `mission.definitionOfDone` names the owner-pinned Project Verified
  Recipes the verifier runs (unique, at most
  `AGENT_MISSION_LIMITS.maxRecipes`), an optional `timeoutMs` per recipe (at
  most 300 seconds) and `allowCiChanges`. When the deadline passes, the
  runner cancels the mission's agents in post-order with
  `terminalReasonCode` `MISSION_DEADLINE` and closes the mission.
  `agent_status` and `agent_result` include the pool as `mission`
  (`AgentMissionSummarySchema` in
  [`packages/contracts/src/agent-missions-api.ts`](../../packages/contracts/src/agent-missions-api.ts)).
- `agent_spawn.isolation: "worktree"` (optional, mission children only)
  confines the child to its own linked worktree and branch, created from the
  checkout `HEAD` before launch (a remediation child's from the reconciled
  commit that failed); its proxied tools resolve inside that
  worktree, and its own children share it. `agent_status.worktree` reports the
  name, branch, base commit and state. It needs a single-repository workspace
  (`NOT_SUPPORTED` otherwise). A worktree is a coordination boundary, not a
  security boundary: every agent of the workspace runs in the same executor.
  Once a mission is closed and all its agents have settled, the runner
  removes each clean mission worktree whose branch the checkout already
  contains, with its branch. Any other worktree stays until the workspace
  closes, and a mission that lost one this way can no longer be verified
  (`WORKTREE_UNAVAILABLE`).
- The brokered proxy operations `mission_spawn` and `mission_status` let a
  mission member orchestrate its own mission from inside the run. An owner
  grants them like any brokered operation: the profile's `maxProxyOperations`
  must list them, and the agent must be spawned with a `preset` (an
  automation workflow agent is refused `ACTION_DENIED`). Each call is decided
  by the coding broker as a `read` under the run's pinned policy, budget and
  kill switch, and recorded as a coding action receipt with step
  `mission_spawn` or `mission_status`; both run in the runner and never reach
  the executor. `mission_spawn` takes only the child's `prompt`,
  `proxyOperations`, budget caps, `isolation` and `preset`
  (`MissionSpawnToolInputSchema` in
  [`packages/contracts/src/mission-proxy-api.ts`](../../packages/contracts/src/mission-proxy-api.ts));
  any other field, a parent, profile, runtime, mission, `ship` or
  `remediate` included, is refused. The runner sets the calling agent as the
  parent, its profile and runtime, and an idempotency key derived from the
  tool call, then admits the child exactly as an owner `agent_spawn` with that
  `parentAgentId`: narrowed to the caller (`FORBIDDEN`), reserved from the
  mission pool (`LIMIT_EXCEEDED`) and admitted under the inherited or a
  narrower preset. The child inherits the project recipes its parent run was
  admitted with (its own list narrowed to them), and a parent whose preset run
  cannot be read refuses the spawn (`CONFLICT`); a brokered child runs with
  `dependencyBootstrap: "none"`, sharing the running agents' install. Because
  the gate decides both operations as a `read`, an owner restricts
  orchestration by leaving `mission_spawn` out of the agent's spawn, not with
  a policy action rule. A brokered spawn may sit at most
  `AGENT_MISSION_LIMITS.maxBrokeredSpawnDepth` levels below the root
  (`LIMIT_EXCEEDED`); an owner `agent_spawn` stays bounded only by the member
  limit. `mission_status` returns the caller's mission summary and a redacted
  view of its members (status, budget, operations, worktree branch and state,
  terminal reason code), or of one member by `agentId`; an agent outside the
  caller's mission, principal or workspace is `NOT_FOUND`, and a caller that is
  not a mission member is `FORBIDDEN`. A refusal comes back as an ordinary
  failed tool result. `mission_spawn` is replayed like a destructive
  operation: a lost outcome is reported unknown, never retried blindly. Neither
  operation verifies, ships or remediates: `agent_verify` stays an owner
  tool.
- `agent_verify` (needs `AGENT_AUTONOMY_ENABLED`; `INVALID_INPUT` for an agent
  that is not a mission root) runs the runner-side verifier and returns the
  verification at once as `RUNNING`; poll `agent_result` (or replay the same
  `idempotencyKey`) for its verdict. A reused key with a different `remediate`
  value is `CONFLICT`, and so is a second verification while one runs. A
  precondition that fails records `BLOCKED` at once with a `code`:
  `ROOT_NOT_SUCCEEDED`, `MEMBERS_ACTIVE`, `UNKNOWN_EFFECTS`,
  `NO_DEFINITION_OF_DONE`, `TOO_MANY_MEMBERS`, `FAILED_MEMBER_CHANGES` or
  `WORKTREE_UNAVAILABLE`. `FAILED_MEMBER_CHANGES` means an agent that did not
  succeed applied a mutation (any, `exec_run` included) in a tree that would
  be reconciled: the checkout, or the worktree of a child that succeeded.
  Verifying again cannot clear it or `TOO_MANY_MEMBERS`, so `agent_result`
  then answers `INSPECT_LOGS`; give children that may fail their own
  worktree. Otherwise the runner first checks every path it would commit:
  the checkout's pending changes and each succeeded worktree child's pending
  changes and branch commits (credential-like files and worktree metadata
  always fail; CI configuration fails unless `allowCiChanges`). A refused
  path ends `FAILED` with `PATH_CHECK_FAILED` before anything is committed.
  The runner then commits the root checkout on its current branch, and
  commits and merges each succeeded worktree child's branch in creation order
  (agent id breaks a tie). A worktree child that did not succeed is never
  merged. A merge conflict ends `CONFLICT` with the paths; it never
  overwrites. The reconciled diff is checked again, and the recipes run in
  order. An unapproved or changed recipe is `BLOCKED`
  with `RECIPE_NOT_APPROVED`, and the rest do not run. A failing recipe or
  path is `FAILED`, and only a full pass is `PASSED`. Only `PASSED` keeps the
  runner's commits on the branch. Every other outcome, a Git step that fails
  midway included, resets the branch to the commit it held when verification
  started (`baseSha`) and keeps the working tree, so no runner commit
  survives it; member branches keep their own commits. `headSha` is the
  reconciled commit the recipes ran on. The evidence (reconciled
  branches, conflicts, recipe exit codes with a bounded, redacted output
  tail, path findings) is bounded by `AGENT_MISSION_LIMITS`. With
  `remediate: true`, a `FAILED` verification with budget and deadline left
  (for a priced profile, cost too) spawns one worktree remediation child
  under the root; the attempt is counted in that child's spawn transaction. That child gets a
  fixed prompt that quotes the evidence as data, plus the root's profile,
  operations and preset, capped by the pool. A mission gets at most
  `AGENT_MISSION_LIMITS.maxRemediationAttempts` remediations. A member that
  joins after a verification started marks it `stale`, so the verdict no
  longer covers the mission. A verification interrupted by a runner restart
  is recorded `BLOCKED` with `RUNNER_RESTART`. On a mission root,
  `agent_result` reports:
  - `VERIFIED` for a current `PASSED` verification;
  - `FAILED` with `nextAction` `REMEDIATE` (budget left) or `INSPECT_LOGS`
    for a current failure or conflict;
  - otherwise `UNVERIFIED` with `nextAction` `VERIFY` when it has a
    Definition of Done.

  `agent_result.verification` carries the latest verification.
- The stuck-loop guard watches every agent's tool calls. After
  `AGENT_STUCK_LOOP_STEER_AFTER` identical failing calls (the same operation,
  input digest, error code, exit code and normalised output head), the runner
  sends the agent one steering message. After `AGENT_STUCK_LOOP_STOP_AFTER` it
  ends the run `LIMIT_EXCEEDED` with `terminalReasonCode` `STUCK_LOOP`
  ([configuration](../configuration.md)). A different failure or a successful
  mutation resets the count; a successful read does not. `agent_status.supervision`
  reports the count and whether the agent was steered. When the `supervision`
  Decision Plane purpose is on, it may also carry `advice` (`advisory: true`,
  `action` of `continue`, `steer` or `cancel`, `confidence`, `looping`,
  `toolCalls` at evaluation, `evaluatedAt`, `decisionId`; schema
  `SupervisionAdviceSchema`). The runner never steers or cancels on it; a
  client may show it to the owner or act on it through `agent_message` or
  `agent_cancel` itself. A later evaluation that yields no advice (a fallback
  or a low-confidence answer) clears the earlier one, so `advice` never
  describes an older state of the run; `toolCalls` shows when it was made.
- When the `failure-diagnosis` purpose is on and the terminal reason is
  `UNCLASSIFIED`, `agent_result` may carry an advisory `diagnosis` with the
  same shape as a GitHub failure's. It never changes `terminalReasonCode`,
  `outcome` or `nextAction`.
- `agent_result` takes the same lookup as `agent_status` and is refused with
  `NOT_SUPPORTED` unless the owner set `AGENT_AUTONOMY_ENABLED`. It reports
  the runner's verdict, derived from the persisted terminal state and the
  agent's effect ledger ([ADR 0007](../adr/0007-autonomous-pi-agents-and-missions.md)):
  `ready` is false while the agent runs (`outcome: null`,
  `nextAction: "WAIT"`). A success is `UNVERIFIED`, because nothing has
  checked its Definition of Done. `VERIFIED` comes only from the runner-side
  verifier: a mission root whose latest verification `PASSED` and is not
  `stale` (see `agent_verify` below). Agent text, a tool result or a log line
  never produces it. `BLOCKED` stays reserved for a mission waiting on an
  external decision and is not produced yet. An
  `outcomeUnknown` run, or one that left a workspace mutation `DISPATCHED` or
  `UNKNOWN`, is `UNKNOWN_EFFECTS` with `nextAction: "RECONCILE_EFFECTS"`, and
  its `outcomeUnknown` is `true`. Any other run that did not succeed is
  `PARTIAL` when a mutation was applied and `FAILED` otherwise.
  `evidence.effects` counts the agent's mutations per ledger state;
  read-safe calls (`files_read`, `files_list` and the searches) only count in
  `evidence.reads` and never change the outcome. An operation without a known
  replay class counts as a mutation. `RAISE_BUDGET` is advised for a TTL
  timeout and for a `LIMIT_EXCEEDED` run whose `terminalReasonCode` is
  `OUTPUT_BYTES_EXHAUSTED`, `USAGE_RECORDS_EXHAUSTED`, or
  `GATEWAY_BUDGET_REFUSED`; provider throttling (`PROVIDER_RATE_LIMITED`,
  `PROVIDER_TRANSIENT`), a per-request bound or any other limit gets
  `INSPECT_LOGS`. Live results include the same `lease` and
  `lineageSpend` projections as `agent_status`. When the owner also set
  `AGENT_MISSIONS_ENABLED`, `agent_result` includes `latestCheckpoint`
  (`AgentCheckpointSummarySchema` in
  [`packages/contracts/src/agent-checkpoints-api.ts`](../../packages/contracts/src/agent-checkpoints-api.ts);
  `null` when no active checkpoint exists or on compacted records). Track A
  checkpoints store redacted, SHA-256 verified dirty-work manifests in the
  existing `ArtifactStore` (reusing `AGENT_SESSION_RETENTION_MS`, clamped to
  `ArtifactStore`'s maximum retention; stored checkpoint artifacts follow
  normal principal-scoped artifact visibility/deletion until Phase 4 Mission
  Control UI in #681) and fail closed on unknown effects, truncated patches,
  `STALE_GENERATION`, dirty target trees, or `STALE_HEAD`. A compacted agent has lost its
  evidence: it reports `ready: true` with `outcome: null`,
  `terminalReasonCode: null`, `lease: null`, `lineageSpend: null`,
  `outcomeUnknown: true` and `evidence: null`, whatever its status. The mapping
  is owned by `agentVerdict` in
  [`apps/runner/src/agent-manager.ts`](../../apps/runner/src/agent-manager.ts).
- `agent_logs` uses a nonnegative decimal byte cursor. Continue with
  `nextCursor` while `hasMore` is true. `truncated` means the requested cursor
  predates `retainedBaseCursor`; it can also coexist with another bounded page,
  so neither flag should be treated as the other.
- `agent_events` is a read-only, principal-scoped typed event reader over the
  same `agent_log_watermarks` byte-offset cursor, refused with `NOT_SUPPORTED`
  unless the owner set `AGENT_EVENTS_V2`. Each page returns canonical
  `identity` (`missionId`, `lineageRootId`, `runId`, deterministic `attemptId`,
  `agentId`, `generation`, `workspaceId`) and schema-versioned `AgentEvent`
  records (`AgentEventSchema` in
  [`packages/contracts/src/agent-events-api.ts`](../../packages/contracts/src/agent-events-api.ts),
  backed by `AgentEventStore` in
  [`apps/runner/src/agent-event-store.ts`](../../apps/runner/src/agent-event-store.ts)
  without forking `AgentTraceStore`). Optional `types` filtering advances
  `nextCursor` across scanned chunks so pagination never stalls; `truncated`
  signals a retention gap before `retainedBaseCursor`. Existing `agent_logs`
  and MCP Events webhook names/payloads remain unchanged.
- `agent_message` accepts a bounded `steer` or `followUp` message and a
  message-specific idempotency key. Its `state` is a receipt that only moves
  forward: `RESERVED` means delivery was durably admitted, `SENT` that it was
  written to the live worker channel (not that the engine saw it),
  `ACKNOWLEDGED` that the engine took it into its own queue, and `APPLIED` that
  the engine reports it reached the model. `REJECTED` means it never took
  effect, and `UNKNOWN` that a restart, a transport loss or the run's end left
  the outcome unproven. `APPLIED`, `REJECTED` and `UNKNOWN` are final, and an
  `UNKNOWN` message is never resent. Only the engine reports `ACKNOWLEDGED`,
  `APPLIED` and its own `REJECTED`: Pi reports a message applied when its
  queue drains it, Pi Durable when the submission settles, and Codex and Claude
  Code reject every message because they run one noninteractive turn. The first
  response is `SENT` at most; replaying the same key returns the current state
  without another send, which is how a client follows the receipt.
- `agent_cancel` is idempotent and cancels descendants in post-order before the
  target. Its bounded result identifies the affected agents; terminal agents
  are not restarted. `receipts` holds one cancel receipt per affected agent that
  had a live run, keyed by its generation, so a repeated cancel returns the same
  receipts: `APPLIED` once the agent ended cancelled, `UNKNOWN` when it ended
  otherwise first. A parked agent's cancel takes effect as it is recorded, so its
  receipt is `APPLIED` at once. A cancel receipt is a stored record that counts
  against the workspace lifetime record capacity; once that is exhausted the
  cancel still happens and its receipt is omitted. `receipts` is optional in the
  schema for older consumers, though the runner always sends it.
- `agent_status` reports `commandReceipts`: the caller's newest message and
  cancel receipts for that agent (at most 20, newest first), each with `kind`,
  the message `mode` and `idempotencyKey` (a cancel carries neither and is
  identified by its `generation`), `state`, server `createdAt` and
  `updatedAt`, and the stored `reason` (redacted and bounded to 1 KiB, or
  `null`). It is scoped to the caller's principal and workspace and never sends
  anything, so it is the read-only way to follow a receipt. Only the single-agent
  `agent_status` read carries it; `agent_list` entries do not.
- Receipt states may grow. A client must treat a state it does not know as not
  final and keep following the receipt, rather than rejecting the result.
- `agent_list` returns a bounded workspace-scoped page of live `agent_status`
  entries (including `lease`, `lineageSpend`, and `terminalReasonCode`) without log payloads.
  Its cursor is opaque (unlike a log cursor), and optional parent/status
  filters narrow the page.

Spawn and message idempotency records are durable for the active workspace.
They are never evicted to admit fresh side effects: once the configured
workspace lifetime-record cap is full, new spawn/message reservations are
rejected. After closure and full-state retention, `agent_status` returns a
bounded `compacted: true` outcome record containing the terminal status,
generation, compaction time, expiry, and the agent's `sessionId` (`null` for
a tombstone written before state schema v21). These tombstones preserve status
and key-collision evidence through the configured lookup horizon (see
[agent runtime limits and retention](../configuration.md#agent-runtime-limits-and-retention)); the SQLite
schema and retention policy are owned by
[`apps/runner/src/state-store.ts`](../../apps/runner/src/state-store.ts) and
[`apps/runner/src/agent-state-repository.ts`](../../apps/runner/src/agent-state-repository.ts).

A runner restart never replays prompts, messages, model requests, or proxy
writes. Any active agent from a prior runner epoch is reconciled: its model
lease is revoked, its container is removed, and its status transitions to
`INTERRUPTED` with `outcomeUnknown: true`.
