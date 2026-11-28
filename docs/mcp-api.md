# MCP usage and tool semantics

## Connection

The current operator deployment has two Streamable HTTP endpoints:

- `https://harness.zuey.me/mcp` for Cloudflare Access Managed OAuth through
  GitHub or Google, where Access is the OAuth authorization server
  ([how the lane works](security-model.md#inbound-mcp-oauth-cloudflare-access-is-the-authorization-server)); and
- `https://api.harness.zuey.me/mcp` for static-header clients using a
  dashboard-managed API key as `Authorization: Bearer <key>`.

The lanes are intentionally non-interchangeable. Managed keys are accepted
only through the fixed Worker gateway; the hidden origin path is not a client
endpoint. `owner-bearer` remains the default authentication contract for
separate private deployments. The
recommended client routes are in the
[README](../README.md#connect-from-ai-clients). Do not treat implementation or
configuration as proof that a specific client has completed live OAuth.

The canonical public tool names are the `RunnerOperationSchema` values in
[`packages/contracts/src/runner-api.ts`](../packages/contracts/src/runner-api.ts).
Inputs, bounds, annotations, and defaults are owned by
[`packages/contracts/src/tool-schemas.ts`](../packages/contracts/src/tool-schemas.ts).
Results use the stable envelope defined in
[`packages/contracts/src/mcp-results.ts`](../packages/contracts/src/mcp-results.ts):
MCP tools return formatted human-readable output, metadata, error details, and
continuation markers in the text content, while preserving the complete machine
envelope in `structuredContent`.

Create, inspect, and revoke managed keys in `/dashboard/api-keys`. The complete
key is returned once at creation; later list responses contain only safe
metadata. Keys grant the same full MCP/RCE authority as their creator, expire
in 1–3,650 days (approximately 10 years), and are limited to 10 active keys per principal. There are no
scopes, recovery, ownership transfer, or rotation endpoint. Rotate by creating
a replacement, updating the client, verifying it, then revoking the old key.
The lifecycle contract is owned by
[`packages/contracts/src/api-key-api.ts`](../packages/contracts/src/api-key-api.ts).

### MCP gateway

A second composition root, `https://<host>/mcp-gateway`, exposes five
meta-tools over a principal-scoped registry of downstream MCP servers. It is a
distinct surface with its own tool list and its own contracts; it is not a mode
of `/mcp`. Static-header clients reach it through the managed API-key lane at
`https://api.harness.zuey.me/mcp-gateway`. The semantics of
every `/mcp` tool above are unchanged by its presence. See the
[MCP gateway](mcp-gateway.md) for the registry, credential references,
permissions, traces, transports, and how each credential lane reaches it,
including downstream OAuth.

A gateway call to a downstream server configured for OAuth that has no usable
grant returns `ok: false` with error code `AUTHORIZATION_REQUIRED` (part of
`ErrorCodeSchema` in
[`packages/contracts/src/mcp-results.ts`](../packages/contracts/src/mcp-results.ts)).
It is not retryable: no tool call can complete the authorization, and the
gateway never opens a browser. The owner must Connect or Reauthorize the
server from the dashboard, then retry. This downstream OAuth is independent
of the Managed OAuth lane that authenticates the client to Cloud Harness.

## Normal workflow

1. Call `workspace_open` with a credential-free HTTPS repository URL, an
   optional ref, and a fresh idempotency key. To inject a retained dashboard
   environment, select its opaque ID and explicitly confirm the injection in
   the same request; omitting either injects nothing.
   The default clone is a single-commit shallow checkout. When an agent needs
   `git_log` history on a freshly opened workspace, pass `fetchDepth` (0 for
   full history, otherwise a commit count) or `shallowSince` (an ISO date or
   datetime); the two are mutually exclusive. A history clone also carries
   file contents (the default clone is blob-filtered), so `git log -p`,
   `git blame`, and old-revision diffs work without network access. Prefer `github_read`'s
   `commit_list`/`compare` actions instead when only GitHub-hosted history is
   needed, since those do not change clone cost.
   To pre-install agent toolkits (e.g. `mattpocock/skills`, `obra/superpowers`,
   or custom Git repos), provide the `toolkits` parameter. Default `owner`
   scope mounts toolkits read-only at `/opt/cloud-harness/owner-skills` without
   polluting git status; `workspace` scope materializes files into
   `.cloud-harness/skills` with `allowToolkitWorkspaceChanges: true`.
   To launch with skills from the owner's Dashboard skill library, pass
   `skillSets: [{ skillSetId, expectedGeneration }]` (at most 16). Each member is
   projected, at the revision the set pinned, into the same `owner` tier as
   `owner`-scoped toolkits, so `skills_list`/`skills_read` see it with source
   `owner` and report its library `revisionId`. The selection is resolved before
   any record, clone, or container exists and fails closed: an unknown set is
   `NOT_FOUND`, a set whose generation moved is `STALE_GENERATION` (409), a
   disabled or archived member is `CONFLICT` (409), and a member whose pinned
   revision or bundle is gone is `NOT_FOUND`. A skill name defined with
   different content by two members, or by a member and an `owner` toolkit, is a
   same-tier `CONFLICT` (409) unless `skillOverrides` (`{ "<name>": "<id>" }`)
   pins one: `<id>` is the member's `skrev_` revision id, or, for a toolkit
   skill, its 64-character hex content digest. `skillOverrides` needs at least
   one skill set or toolkit. The selection is part of the idempotency
   fingerprint and is recorded per workspace.
   Licensed AgentKit kits use `{ kind: 'agentkit', kitId, channel }`: the runner
   resolves and signature-verifies the registry manifest with the operator's
   stored licence token, verifies the package digest, and mounts the kit skills
   read-only under `owner` scope only (licensed content is never written into a
   repository).
2. Subsequent tool calls may omit `workspaceId`. The runner resolves it in this
   order: an explicit `workspaceId`; the sole `ACTIVE` or `CREATING` workspace; a
   sole recoverable record when nothing is active; otherwise the caller's
   `workspace_set_active` preference among recoverable records. More than one
   active workspace, or several recoverable records with no preference, returns a
   structured `CONFLICT` naming the candidate ids rather than guessing. Because the
   destructive tools (`workspace_close`, `workspace_finalize`, `files_write`,
   `git_commit`) accept an optional `workspaceId`, pass it explicitly whenever more
   than one workspace is counted. `workspace_open` never moves the preference.
3. Use bounded file and code-intelligence tools for inspection and edits.
   `files_write_batch` allows atomic multi-file creation with parent directory
   scaffolding in one call.
4. When ready to publish, use `workspace_finalize` to run preflights, stage,
   commit, and push to origin in a single idempotent transaction.
5. Read cursors and `truncated` or use `readAll: true` instead of assuming a response is complete.
6. Close shells and sessions, cancel unwanted tasks, then call
   `workspace_close`.

Reusing an idempotency key with identical parameters returns the prior created
resource, delivery state, or confirmed mutation for that workspace without
duplicating work:

- Creation ops (`workspace_open`, `shell_open`, `sessions_open`, `tasks_run`,
  `agent_spawn`, `agent_message`) return the existing handle or reservation.
  For `workspace_open`, an omitted `networkProfile` resolves through the
  instance default and is a different parameter from an explicit
  `network-none`; reusing a key across the two returns `CONFLICT` instead of
  replaying a workspace opened under another profile.
- Git mutations (`git_commit`, `git_push`, `workspace_finalize`) take the key
  on the initial attempt and reuse it to reconcile an unverified outcome (e.g.
  `UNKNOWN_REMOTE_STATE`). A same-key replay reporting `alreadyFinalized: true`
  is confirmed success.
- `files_write_batch` and idempotency-enabled `github_action` mutations
  (`pr_comment`, `issue_comment`, `issue_labels_add`, `issue_publish`, `pr_review`,
  `pr_review_comment`, `pr_review_reply`, `pr_reviewers_request`, `pr_merge`,
  `pr_auto_merge_enable`) replay
  their cached result within their configured retention window (GitHub action
  idempotency records expire after 24 hours).

## Coding-agent operations

The six `agent_*` tools run a bounded Pi coding session against an existing
`networkMode: "none"` workspace. Their exact input limits and result shapes
are the executable `TOOL_SCHEMA_BY_NAME` and `Agent*DataSchema` definitions in
[`packages/contracts/src/tool-schemas.ts`](../packages/contracts/src/tool-schemas.ts)
and
[`packages/contracts/src/runner-api.ts`](../packages/contracts/src/runner-api.ts).
Agent calls do not refresh the parent workspace idle TTL.

- `agent_spawn` durably reserves the prompt, budgets, profile, parent, and
  requested proxy-tool subset before launch. Its result is an acknowledgement
  with an opaque ID, generation, status, and replay flag—not prompt
  completion.
  When the owner has set an aggregate model spend policy (daily or monthly,
  for the principal or for one model profile), the spawn also reserves its
  whole `maxCostMicros` against it. A spawn that would take any applicable
  policy over its limit is refused with `LIMIT_EXCEEDED` (429, not
  retryable: an unchanged retry right away fails the same way) before any
  agent exists. The message names the policy and the remaining headroom, so
  lower `maxCostMicros` or wait for open runs to settle. Aggregate spend is
  an estimate, not provider billing: a run counts entirely in the UTC window
  it was admitted in, so spend near a window boundary can exceed one
  window's limit. Per-run caps are unchanged, and a replayed spawn never
  reserves twice. `model_spend_summary` reads the policies and the estimated
  spend in each window; no MCP tool changes them. The owner manages them
  through the dashboard routes described in
  [Models & Budgets](../docs-site/dashboard/models.md#spend-policies).
- `agent_status` accepts exactly one of the agent ID or spawn idempotency key.
  While full state is retained, it reports lineage, configured policy and
  budgets, usage, timestamps, terminal reason, and `outcomeUnknown`.
  `SPAWNING`, `RUNNING`, and `CANCELLING` are nonterminal; `SUCCEEDED`,
  `FAILED`, `CANCELLED`, `TIMED_OUT`, `LIMIT_EXCEEDED`, and `INTERRUPTED` are
  terminal.
- `agent_logs` uses a nonnegative decimal byte cursor. Continue with
  `nextCursor` while `hasMore` is true. `truncated` means the requested cursor
  predates `retainedBaseCursor`; it can also coexist with another bounded page,
  so neither flag should be treated as the other.
- `agent_message` accepts a bounded `steer` or `followUp` message and a
  message-specific idempotency key. `RESERVED` means delivery was durably
  admitted, `SENT` means it was written to the live worker channel (not that
  the model acted on it), `REJECTED` means it was not accepted, and `UNKNOWN`
  means restart or transport loss prevented a trustworthy determination.
  Replaying the same key returns the recorded state without another send.
- `agent_cancel` is idempotent and cancels descendants in post-order before the
  target. Its bounded result identifies the affected agents; terminal agents
  are not restarted.
- `agent_list` returns a bounded workspace-scoped page without log payloads.
  Its cursor is opaque (unlike a log cursor), and optional parent/status
  filters narrow the page.

Spawn and message idempotency records are durable for the active workspace.
They are never evicted to admit fresh side effects: once the configured
workspace lifetime-record cap is full, new spawn/message reservations are
rejected. After closure and full-state retention, `agent_status` returns a
bounded `compacted: true` outcome record containing the terminal status,
generation, compaction time, and expiry. These tombstones preserve status
and key-collision evidence through the configured lookup horizon; the SQLite
schema and retention policy are owned by
[`apps/runner/src/state-store.ts`](../apps/runner/src/state-store.ts) and
[`apps/runner/src/agent-state-repository.ts`](../apps/runner/src/agent-state-repository.ts).

A runner restart never replays prompts, messages, model requests, or proxy
writes. Any active agent from a prior runner epoch is reconciled: its model
lease is revoked, its container is removed, and its status transitions to
`INTERRUPTED` with `outcomeUnknown: true`.

#### Persisted sessions and `continueFrom`

When the operator enables agent session persistence (off by default; see
[configuration](configuration.md#managed-agents)), the runner records each
completed user, assistant, and tool-result message of a new agent's Pi session
in its state store. A run is still never resumed in place: `continueFrom`
starts a *new* agent, with its own ID, container, model lease, and budget,
whose session is first loaded with the earlier agent's verified history and
then given the new `prompt`.

- A continuation runs on the earlier agent's model profile, because its history
  was produced by that model and replaying it into another provider or model
  is not supported. `profileId` may be omitted on a `continueFrom` spawn and
  then inherits that profile; a `profileId` that resolves to a different
  profile is refused with `INVALID_INPUT`. Every other spawn still requires
  `profileId`.
- `agent_status` and `agent_list` add `session` (`persisted`, `continuable`,
  `messages`, `bytes`), `run.resumable` (`false` except for the durable engine below), and
  `continuedFrom` for an agent spawned with persistence. Agents spawned with
  persistence off report none of these fields.
- A session becomes continuable when its agent reaches any terminal status,
  including `CANCELLED` and `INTERRUPTED`. It is not continuable when its log
  is incomplete, exceeded the configured message or byte bounds, or would
  have pushed the stored sessions of its workspace, owner, or instance past
  their aggregate byte budget; the run itself is not affected. A tool call the
  earlier run never answered is closed before the new prompt with the outcome
  the runner settled for it (see
  [Agent tool receipts and replay](#agent-tool-receipts-and-replay)), or with a
  generic interruption error when it has none.
- `continueFrom` is refused before any agent exists with `NOT_SUPPORTED` when
  persistence is off; `NOT_FOUND` for an agent outside this owner and
  workspace; `STALE_GENERATION` for an earlier workspace generation;
  `CONFLICT` (retryable) while the earlier agent is still running; `CONFLICT`
  when it has no persisted session, its log is not continuable, its model
  profile is no longer enabled, or another agent already continued it (each
  session has at most one successor; continue that one instead);
  `LIMIT_EXCEEDED` when the replayed log and the new prompt together cannot
  fit one agent start record (the earlier agent stays continuable with a
  shorter prompt) or when copying the log would exceed the workspace, owner,
  or instance session byte budget (the message names which; it is not
  retryable as is, since stored sessions are freed only when retention purges
  them or their workspace closes, so start a fresh agent instead); and
  `EXPIRED` once retention purged the log. Normal spawn
  admission and budget checks also apply. When the log leaves little room,
  repository guidance is shortened to fit.
- Repository guidance is composed into the new prompt as for any spawn. Pass
  `repositoryContext: "none"` to avoid repeating guidance the history already
  holds.
- Closing or expiring the workspace deletes its persisted sessions; sealed
  sessions are otherwise purged after the configured retention.

#### Durable engine (`runtime`)

When the operator enables the durable engine (off by default; see
[configuration](configuration.md#managed-agents)), `agent_spawn` accepts
`runtime: "pi-durable"`. The default, `"pi-coding"`, is what every spawn without
`runtime` runs, and its start, status, and results are unchanged. A durable
agent keeps its session in a runner-side store shared by its whole
`continueFrom` lineage, independent of session persistence:

- `runtime` is refused with `NOT_SUPPORTED` while the engine is off, also for a
  `continueFrom` of a durable agent. A continuation runs on its predecessor's
  engine: omit `runtime` to inherit it; a different `runtime` is
  `INVALID_INPUT`.
- `agent_status` and `agent_list` add `runtime: "pi-durable"` for a durable
  agent, alongside the session fields above. `run.resumable` is `true` only
  when the ended run left unfinished work in the store, for example a run cut
  off by a runner crash; it is never `true` for a cancelled run, and a runner
  that stops gracefully cancels its agents.
- A durable run whose store is still over `AGENT_DURABLE_MAX_LINEAGE_BYTES`
  when the run ends (it normally ends `LIMIT_EXCEEDED`) reports
  `session.continuable: false` and `run.resumable: false`, and a
  `continueFrom` of it is `CONFLICT`, since no continuation could commit to
  it. The runner decides this at the end of the run, against the closed store
  and the cap configured then; a mid-run measurement that passed the cap only
  because of the write-ahead log does not count. A run ended by an aggregate
  session byte budget stays continuable; its continuation succeeds once the
  budget frees up.
- A continuation resumes that unfinished work before the new `prompt`. A tool
  call the run left in flight is asked of the runner again under its original
  request ID, so the effect ledger below settles it: the model gets the stored
  or reconciled result, `EFFECT_NOT_APPLIED`, or `EFFECT_UNKNOWN`, a call that
  never reached the executor runs now, and the runner never issues a
  dispatched mutation again. A continuation of a
  cancelled agent cancels the unfinished work instead and runs only the new
  prompt. Nothing resumes without an explicit `continueFrom`.
- Each run gets its own model lease and budget; work resumed from the
  predecessor counts against the continuation's caps. A run whose store
  outgrows the configured size cap, or whose writes would pass or have passed
  the workspace, owner, or instance session byte budget (the store's size on
  disk counts toward them), ends as `LIMIT_EXCEEDED`; a durable continuation
  is refused with `LIMIT_EXCEEDED` while usage is already over one of those
  budgets.
- Closing or expiring the workspace deletes the lineage's store; it is also
  deleted once retention purged every session of its lineage.

#### Agent tool receipts and replay

An agent's proxied workspace tool calls are not MCP tools, but the runner keeps
an effect ledger for them so that a call delivered twice never acts twice. The
agent runtime names each proxy request after the model's tool call ID, and the
runner keys the ledger by that request ID, the operation, and the agent's
lineage (an agent and every `continueFrom` successor of it), so a continuation
repeating an earlier call finds the earlier outcome. Each operation's replay
class is `AGENT_PROXY_REPLAY_CLASS` in
[`packages/contracts/src/runner-api.ts`](../packages/contracts/src/runner-api.ts);
the ledger and its fences are in
[`apps/runner/src/agent-manager.ts`](../apps/runner/src/agent-manager.ts) and
[`apps/runner/src/agent-effect-reconciler.ts`](../apps/runner/src/agent-effect-reconciler.ts).

- A tool call's request ID is derived from its tool call ID and the number of
  earlier tool call blocks in the session transcript that carry the same ID,
  whether or not Pi executed them, so a provider that repeats or omits IDs
  still gets one request ID per call, and a replay of the transcript derives
  the same IDs.
- A first call's result is the executor's result. The runner records the call
  before it reaches the executor and records its outcome, with the result's
  hash, before sending the result. When the executor request itself fails, for
  example because a cancel or a graceful runner stop aborted it, a read gets
  the failure, but a mutation gets `EFFECT_UNKNOWN` and is recorded as unknown,
  because it may have landed before the failure. A durable run cancelled at
  that point can end before its engine stores that answer, so its transcript
  shows the call as aborted instead. An agent spawned with session persistence or on the
  durable engine also stores the exact result text (its receipt) until its lineage holds
  `AGENT_MAX_RECEIPT_BYTES_PER_LINEAGE` bytes; any other result is kept as a
  hash only and replays as if its receipt had been purged.
- A repeated call whose result text is stored returns those bytes exactly,
  applied or rejected, and runs nothing.
- A repeated read-safe call whose receipt was purged runs again, and its result
  carries `replayed: "re-executed"`. A repeated read whose earlier outcome was
  lost runs again unmarked, since the model never saw a result.
- A mutation is never issued again by the runner. A repeated mutation whose
  receipt was purged returns `EFFECT_RECEIPT_UNAVAILABLE`. One whose outcome was
  lost (a crash or restart mid-call) is reconciled from workspace state: a
  conditional write is applied when its target holds the content recorded at
  dispatch, and a patch when its target holds the content the patch produces
  from the file read just before dispatch. A delete, mkdir, or move is applied
  only when the workspace changed from the state observed just before dispatch.
  The runner reads a patch, delete, mkdir, or move target before dispatch only
  for an agent that records a session (the only kind a continuation
  reconciles); without that observation the outcome stays unknown. A delete
  whose path existed is gone, an mkdir whose path was absent is a directory, a
  move whose source existed left it for an existing destination. An end state that would also
  hold had the call failed (deleting a path that never existed, creating a
  directory that already existed) is not taken as applied. An applied outcome
  returns a result with `reconciled: true`; a write whose target still holds
  its earlier content, or an mkdir whose directory is absent, returns
  `EFFECT_NOT_APPLIED` (retryable with a new tool call); any other state
  returns `EFFECT_UNKNOWN` and the owner should inspect the affected paths
  before the work is repeated.
- `EFFECT_NOT_APPLIED` is only as strong as the executor being quiesced. After
  a runner crash, an executor process that was still running the call can
  land the mutation after reconciliation observed the workspace, so a call
  reported not applied may still appear later. Read the target before
  re-issuing a mutation whose earlier attempt was interrupted by a crash.
- The same request ID with a different payload returns `CONFLICT` without
  running, whatever the recorded outcome.
- Before a continuation's first turn, the runner settles every tool call the
  earlier transcript left unanswered, because the model would otherwise issue
  the same intent again under a new tool call ID that the ledger cannot match.
  It looks each call up in the lineage's ledger, reconciles a mutation whose
  outcome was lost as above, and the runtime closes the call with the result:
  an applied or rejected call gets its stored result, a mutation that did not
  land gets `EFFECT_NOT_APPLIED`, and an undecidable one gets `EFFECT_UNKNOWN`,
  which tells the model the effect may have landed and to read the target
  before any retry. The transcript keeps the model's raw arguments while the
  runtime dispatched them after dropping optional nulls and coercing string
  numbers and booleans, so the two are compared in a form those steps do not
  change. A call whose arguments still differ from the payload recorded for
  its request ID (a provider reused the ID, or a coercion the comparison does
  not model) never gets that payload's result and is never reported as not
  run: a mutation that reached the executor gets `EFFECT_UNKNOWN`, and one
  that did not keeps the generic interruption. A call that never reached the executor, a read whose result is not
  retained, or a tool call ID left unanswered more than once in the transcript keeps the generic interruption.
  A reply that stopped with `error` or `aborted` never ran its calls and is
  left out of the model's context on replay, so its calls are neither closed
  nor settled.
  At most 64 outcomes are carried, each bounded in size; a larger stored result
  is summarized.
- The durable engine needs no such transcript step. Its request ID is the
  durable task ID, which a resume keeps, and it reruns every interrupted tool
  call, mutations included, under that ID. The ledger then answers the rerun
  as a repeated call (stored result, reconciled outcome, `EFFECT_NOT_APPLIED`,
  `EFFECT_UNKNOWN`, or `EFFECT_RECEIPT_UNAVAILABLE` for a purged receipt), and
  runs a call that never reached the executor for the first time. A call in
  flight when the run was killed is therefore settled rather than handed to the
  model as a bare interruption that it would issue again under a new ID. A
  cancelled predecessor's unfinished calls are aborted, never rerun.
- Only the agent of the current runner epoch and agent generation can record an
  outcome, add usage, or append session messages; recording an outcome also
  needs the active workspace generation, and an agent that a successor
  continued can do none of these.
  Receipts are kept for the session retention and deleted with the workspace's
  sessions.

### Model setup and spend

Eight tools let a client choose a model for `agent_spawn` and prepare its
profile: `model_provider_list`, `model_catalog_search`,
`model_connection_verify`, `model_profile_list`, `model_profile_validate`,
`model_profile_create`, `model_profile_update`, and the read-only
`model_spend_summary`. They are scoped to the caller's principal and run in
the runner on the same control service as the Dashboard's model routes, so
the catalog cache, the per-principal connection-check rate limit, the
revision plan, and the gateway sync are shared. Inputs and the strict result
schemas are owned by
[`packages/contracts/src/model-tool-schemas.ts`](../packages/contracts/src/model-tool-schemas.ts);
the runner parses every result against its schema before returning it, so a
field the schema does not list, such as key material, fails the call instead
of reaching the client. Local stdio mode refuses them with `INVALID_INPUT`,
because profiles live in the remote runner.

The Dashboard keeps the owner's decisions:

- **No key, lifecycle, or policy tool.** Credentials are added, rotated, and
  deleted only on the Dashboard; `model_provider_list` returns their
  metadata, never a key. No tool activates, disables, or deletes a profile,
  refreshes the catalog, or changes a spend policy.
- **Created disabled.** `model_profile_create` always saves a `DISABLED`
  profile (`activation: "dashboard_required"`), which the gateway does not
  serve until the owner activates it. `model_profile_update` keeps the
  profile's status.
- **Escalations need the owner.** An update that would move the profile to
  another credential, raise a token or cost limit, lower a price that is not
  catalog-verified, carry override prices to another model or credential, or
  widen proxy operations, and any save that would use a Custom upstream URL
  that none of the principal's profiles on that credential uses, is refused
  with `OWNER_APPROVAL_REQUIRED` (403, not retryable,
  `resumeAction: "dashboard:models"`), whatever the profile's status. The rules are owned by
  [`apps/runner/src/model-profile-guard.ts`](../apps/runner/src/model-profile-guard.ts)
  and are applied inside the save's transaction, so nothing is written; the
  refusal is audited separately as `model_profile.change_refused` with the
  actor `mcp`. A draft `model_connection_verify` with an unbound Custom
  upstream URL is refused the same way before any request is sent, and audited
  as `model_connection.refused`. `model_profile_validate` reports the same
  escalations without writing, and the Dashboard can save every one of them.
- **A create has no baseline.** The other rules compare a change with the
  profile's current revision, so only an unbound Custom upstream can refuse a
  create: its limits, override prices, and proxy operations are what the
  client chose. Dashboard **Activate** approves that whole MCP-authored
  revision, so the owner reviews them before activating.
- **Idempotency and generations.** Create and update require an
  `idempotencyKey`. The record is keyed by principal, tool, and key, bound to
  a SHA-256 fingerprint of the rest of the input, written in the save's
  transaction, and kept for 24 hours: the same key and input return the first
  result with `replayed: true`, and the same key with other input returns
  `CONFLICT`. A refused or failed call records nothing, so its key can be
  reused. Replaying an update of an `ACTIVE` profile also resyncs the gateway
  when its snapshot is behind, so a retry heals a sync lost after the commit.
  A save whose draft check could not be kept after the commit still succeeds;
  its result, and every replay of it, then omits `lastVerification`. Update also requires `expectedGeneration`; a moved generation
  returns `CONFLICT`, recovered by re-reading `model_profile_list`.
- **Audit.** Saves and connection checks are audited with the actor `mcp`;
  reads are not audited. Audit details name the route, limits, and price
  source, never a key, price, or URL path.

`model_spend_summary` returns the same body as the Dashboard's spend route:
the UTC day and month windows (settled, reserved, and unreconciled estimates)
and the policies that bound them, optionally narrowed to one `period`.

### Repository guidance bootstrap

Repositories ship guidance for coding agents (`AGENTS.md`, `CLAUDE.md`,
`REVIEW.md`, `DESIGN.md`, client rule directories, and similar). Two consumers
need the same answer to "which of these apply", so one selection owns it:
[`packages/contracts/src/repository-guidance.ts`](../packages/contracts/src/repository-guidance.ts)
decides precedence, explicit overrides, duplicate suppression, bounds, and the
composed block. The worker's `INSTRUCTION_CANDIDATES` in
[`worker/harness-worker.mjs`](../worker/harness-worker.mjs) owns which paths are
discovered and which client each targets.

- **Managed agents.** `agent_spawn` places the applicable guidance in the
  agent's first message, in a delimited untrusted block ahead of the caller's
  task, which is carried byte-for-byte. `repositoryContext` selects the client
  family (`none` sends the task alone); the omitted default is set in
  [`apps/runner/src/agent-manager.ts`](../apps/runner/src/agent-manager.ts) and
  is deliberately not a schema default, so existing callers' idempotency
  payloads are unchanged. The block is bounded and truncated deterministically
  rather than dropped. Because the model gateway reserves one input token per
  request byte and every turn re-sends the first message, guidance and task
  together take at most a quarter of the agent's `maxInputTokens`; raise that
  budget, or pick a narrower `repositoryContext`, when guidance is skipped
  with `context-budget`. The report is charged to `maxOutputBytes` like any log
  event, so with a very small output budget it shrinks to counts or is omitted
  rather than ending the agent. What was injected, skipped, or cut is recorded as a
  `repository_context` event in `agent_logs`, with paths and digests but never
  content. Guidance is composed before any model lease or container exists: if
  it cannot be scanned the agent fails closed (`FAILED`, with a terminal reason
  suggesting a retry or `repositoryContext: "none"`) instead of starting
  without guidance.
- **External clients.** A fresh `workspace_open` result carries a content-free
  `repositoryContext` summary. It is best-effort: a scan failure never fails
  the open, and an idempotent replay includes it only while the runner still
  holds the snapshot. To act on guidance, call `workspace_context` with the
  client's own `clientProfile` and read the active paths.
- **One decision.** `workspace_context` instruction items report
  `activeForClient` and, when inactive, an `inactiveReason`
  (`not-targeted`, `unreadable`, `overridden-by:<path>`, `duplicate-of:<path>`)
  from the same selection the bootstrap uses, so the manifest and an agent's
  first message cannot disagree. Rule-directory files target only the client
  that reads that directory, and client configuration such as
  `.aider.conf.yml` is listed but never read into an agent's context.
- **Snapshot reuse.** The runner caches one digest-addressed snapshot per
  workspace generation and reuses it while a stat fingerprint of the candidate
  files is unchanged; any guidance edit causes a rescan before the next spawn.
  A scan that hit its deadline is used once but never cached, and a file
  dropped by the snapshot byte budget is named in a `BUDGET_EXCEEDED` warning.
  A link between guidance files (such as `CLAUDE.md -> AGENTS.md`) is read,
  but a guidance path linked to any other file contributes no content.

## Skills over MCP extension

The Streamable HTTP `/mcp` root also serves the official
[Skills extension](https://modelcontextprotocol.io/extensions/skills)
(`io.modelcontextprotocol/skills`, SEP-2640), declared in the server
capabilities as written for protocol revision `2026-07-28` (`server/discover`).
It is a protocol surface beside the tools, not a tool: `tools/list` and the
`skills_list`, `skills_read`, and `skills_run` tools are unchanged. Local stdio
mode and `/mcp-gateway` do not advertise it.

Decisions that are easy to misread:

- **Scope.** The `/mcp` root serves only `built-in` skills and the
  authenticated principal's own enabled library skills (the `owner` tier),
  because its caller is a principal, not a workspace. The workspace-bound
  endpoint `/mcp/workspaces/<workspaceId>` additionally serves that one
  workspace's `workspace` tier (`.cloud-harness/skills`, where workspace
  toolkits are applied) and `repository` tier (`.agents/skills`,
  `.codex/skills`, `.claude/skills`), read from its checkout. Every call there
  re-checks that the workspace belongs to the caller and is `ACTIVE` with an
  unexpired lease, so access stops on the next call after a close or expiry; a
  missing, foreign, closed, failed, or expired workspace is the same `-32602`
  "workspace is not available", and reading does not extend the lease.
  Workspace-tier URIs are refused (`-32602`) on the root endpoint and on any
  other workspace's endpoint. Precedence follows the executor's resolver: a
  name present in several tiers is served at each tier-qualified URI. Within
  the `workspace` and `repository` tiers a skill is keyed by its directory
  name, which must equal its frontmatter `name` or the skill is not served;
  the highest-ranked root holding a skill directory of a name decides it, and
  if that copy cannot be served the name is not served from a lower-ranked
  root. Only the first 60 directories of each such root, by name, are
  considered. In the `built-in` and `owner` tiers, same-named skills with
  differing content are a conflict served under neither, as a launch would
  refuse it.
- **Methods.** `skills/list`, `skills/get`, and `resources/read`. Skills are
  discovered only through `skills/list`: `resources/list` and
  `resources/templates/list` answer empty so the declared `resources`
  capability is complete. The optional `resources/directory/read` is not
  implemented, so `directoryRead` is not declared.
- **Addressing.** `skill://cloud-harness/<tier>/<name>/<file>` for `built-in`
  and `owner`, `skill://cloud-harness/<tier>/<workspaceId>/<name>/<file>` for
  `workspace` and `repository`; a skill is addressed by its `SKILL.md` URI,
  and only the canonical encoding of a file this server listed is accepted.
- **Manifests.** Every entry carries the verbatim frontmatter and a complete
  per-file manifest (`uri`, `sha256:<hex>` digest, byte size) computed from the
  bytes on disk. Manifests are cached: an owner skill's for as long as its
  immutable bundle, a built-in skill's only while its directory and `SKILL.md`
  are unchanged and for a few seconds at most, so a listing can briefly lag an
  in-place edit of a nested built-in file. A read checks the bytes it returns
  against the manifest and rebuilds the manifest from disk on a mismatch; it
  never returns bytes that disagree with it. Workspace and repository content
  is mutable and repository-controlled, so it is never cached: each call
  hashes it afresh, and a read whose bytes differ from the manifest built in
  the same call fails as changed rather than returning them. Only the head of
  a `SKILL.md` (the 64 KiB frontmatter bound plus its fences) is parsed; the
  whole document is still hashed and served. A skill with a
  symlink, a special file, a file name that is not UTF-8, unusable frontmatter, more than 512
  files or 16 MiB, directories nested deeper than 32 levels, or a resource URI
  longer than 1024 characters is omitted rather than served partially.
- **Pages.** A `skills/list` page ends early, with a `nextCursor`, before its
  serialized entries outgrow a fixed byte bound, so a page of large manifests
  is split rather than refused.
- **Caching.** Results carry `ttlMs: 30000` and `cacheScope: "private"`,
  because the data is per-principal.
- **Errors.** An invalid, unknown, or unserved URI or cursor, and an
  unavailable bound workspace, are `-32602`; a file that changed since its
  manifest was computed is `-32603` asking the client to re-run `skills/get`;
  other runner or verification failures are `-32603` with a generic message.
- **Reading is not activation.** These methods reach only read-only runner
  operations. Loading, approving, and activating a skill is the host's
  decision, and running a script still goes through `skills_run` with its
  own digest pin and privilege grant; the extension's per-file digests are not
  a `skills_run` approval.

Executable owners:
[`apps/api/src/skills-extension.ts`](../apps/api/src/skills-extension.ts),
[`apps/runner/src/skill-extension-service.ts`](../apps/runner/src/skill-extension-service.ts),
[`packages/contracts/src/skills-extension.ts`](../packages/contracts/src/skills-extension.ts),
and
[`test/integration/skills-extension-http.test.ts`](../test/integration/skills-extension-http.test.ts).

## MCP Events (webhook delivery)

The remote Streamable HTTP API (`/mcp`, `/mcp/workspaces/<workspaceId>`, and
the managed API-key lane) advertises `capabilities.events` in
`server/discover` and serves `events/list`, `events/subscribe`, and
`events/unsubscribe` from the MCP Events design sketch at protocol revision
`2026-07-28`. It exists so a client such as ChatGPT can learn that a durable
task or managed agent finished without polling. It is a protocol surface beside
the tools, not a tool: `tools/list` is unchanged, and local stdio and local
HTTP backends, like `/mcp-gateway`, do not advertise it.

Decisions that are easy to misread:

- **Webhook mode only.** Only `delivery.mode: "webhook"` is accepted, because
  that is the mode ChatGPT supports; any other mode is refused as unsupported.
  The event-specific JSON-RPC error codes follow the sketch revision ChatGPT
  implements (`-32011`…`-32015`). They live in one constant,
  `MCP_EVENTS_ERROR_CODES`, so a protocol renumbering is a single change.
- **Four terminal-state events.** `cloudharness.task.completed`,
  `cloudharness.task.failed`, `cloudharness.agent.settled`, and
  `cloudharness.agent.failed`. Their filter arguments, payload schemas, and the
  status sets each one covers are owned by `MCP_EVENT_DEFINITIONS` and are
  returned verbatim by `events/list`. A task event fires once, on the task's
  first transition into a terminal status, including a task the runner marks
  `RUNNER_RESTARTED` after a restart. `agent.settled` means the agent reached
  its terminal `SUCCEEDED` record and released its runtime; a turn ending is
  never settlement.
- **Payloads are notifications, not results.** They carry identifiers, status,
  exit or error codes, and timestamps only, never command text, output,
  prompts, or messages. Read the result with `tasks_status` or `agent_status`
  after the event arrives.
- **Owner scoping.** Subscriptions belong to the authenticated principal, and
  a `workspaceId`, `taskId`, or `agentId` filter must name something that
  principal owns. An unauthenticated request is refused before reaching the
  runner. Events fan out only to the owner's matching, unexpired
  subscriptions.
- **Subscriptions are leases.** A subscription is identified by principal,
  callback URL, event name, and canonical arguments, so re-subscribing is an
  idempotent refresh that extends it and returns its current
  `deliveryStatus`. Grants are finite even for `ttlMs: null`; the client
  refreshes before `refreshBefore`. Re-subscribing with a different secret
  rotates it, and deliveries carry both signatures for a short grace window.
  `events/unsubscribe` is idempotent and always returns an empty result. The
  per-principal active quota, the cap on retained (including revoked and
  expired) rows, and the TTL bounds are owned by `MCP_EVENTS_LIMITS`; either
  limit answers `-32013`.
- **No replay.** Events are recorded only for subscriptions that exist when the
  transition commits. `cursor` is always `null`, and a requested `cursor` or
  `maxAgeMs` is accepted but ignored.
- **At-least-once delivery.** The body is
  `{eventId, name, timestamp, data, cursor: null}`, signed per
  [Standard Webhooks](https://www.standardwebhooks.com/) with `webhook-id`
  (equal to `eventId`), `webhook-timestamp`, and `webhook-signature`
  (`v1,<base64>`, space-separated during a secret rotation), plus
  `X-MCP-Subscription-Id`. A retry re-sends the same `webhook-id` and body, so
  receivers must deduplicate on it. `410` and `413` responses stop retries for
  that delivery; other failures are retried within a bounded window owned by
  [`apps/runner/src/mcp-event-service.ts`](../apps/runner/src/mcp-event-service.ts)
  and then abandoned.
- **Callback verification.** Before the first subscription for a
  principal and callback URL, the API posts a signed
  `{"type":"verification","challenge":...}` request and requires a `2xx`
  JSON response echoing the same `challenge`; a pass is reused for a bounded
  period. Callback URL rules are in the
  [security model](security-model.md#mcp-events-webhook-egress).
- **Stopping delivery.** Subscriptions created over a managed API key stop
  when that key is revoked or expires. OAuth-lane subscriptions lapse at their
  TTL unless the client refreshes them. The dashboard lists and revokes the
  owner's subscriptions (`/dashboard/api/v1/event-subscriptions`, newest
  first, with `truncated` set when the bounded page omits older rows) but
  never creates one, and a client that re-subscribes reactivates a revoked
  subscription; to stop a client permanently, revoke its credential.

Executable owners:
[`packages/contracts/src/events-api.ts`](../packages/contracts/src/events-api.ts),
[`apps/api/src/events/`](../apps/api/src/events/),
[`apps/runner/src/mcp-event-service.ts`](../apps/runner/src/mcp-event-service.ts),
[`apps/runner/src/event-outbox.ts`](../apps/runner/src/event-outbox.ts), and
[`test/integration/mcp-events-http.test.ts`](../test/integration/mcp-events-http.test.ts).
These tests use a mock callback receiver; they are not evidence of a live
ChatGPT subscription (see
[operations](operations.md#mcp-events-deployment-verification)).

## Semantics that are easy to misread

- `files_apply_patch` is not a unified-diff parser. It performs one exact
  `oldText` to `newText` replacement and rejects a missing or non-unique
  `oldText`. Supply `expectedSha256` when a concurrent edit must be detected.
- `files_write` replaces a file atomically inside the workspace. Its
  `expectedSha256` option requires the target to exist and match.
- `exec_run` accepts raw Bash and is intentionally remote code execution
  inside the executor. It is request-owned and bounded by timeout/output
  settings. Standard execution runs as user `10001:10001` with `--read-only` rootfs
  and dropped capabilities. When `privileged: true` is requested in `cloudflare-access` mode,
  it requires a valid `approvalGrantToken`. An unapproved request returns `PRIVILEGE_APPROVAL_REQUIRED`
  with a `grantId` for the operator to approve in the dashboard. Approved grants
  execute once in an isolated ephemeral container with `try/finally` cleanup.
  In `owner-bearer` mode, `privileged: true` is rejected as `FORBIDDEN` to prevent unbrokered elevation.
  If its API request disconnects or reaches the API deadline, the
  runner terminates and verifies the operation's process groups; the workspace
  remains active for later calls.
- `bash` is a convenience entry point, not a second engine. With
  `target: "workspace"` (the default) it is `exec_run` without the privileged
  fields: the same workspace resolution, lease and mutation lock, output
  ceiling, redaction, and `async: true` operation handle for `operation_status`,
  `operation_wait`, and `operation_cancel`. Its result is the `exec_run`
  envelope plus `data.target`, both when returned directly and when read
  through an operation handle (whose `kind` is `exec_run`). `bash` has no
  `privileged` or `approvalGrantToken` field and rejects both; privileged
  commands stay on `exec_run` and its approval flow. A `command` containing a
  NUL byte is `INVALID_INPUT` for both `bash` and `exec_run`.
  With `target: "toolbox"`, the command runs in a login shell (`bash -lc`, as
  in a workspace) inside a fresh container from the executor image with the
  executor's hardening, `--network none`, no workspace checkout, no secrets,
  and no Docker socket. The runner creates the container, then starts and
  attaches to it, so it exists by name before any stop decision. Whether the
  command exits, reaches the output bound, times out, or is cancelled, the
  runner removes the container by that exact name and retries the removal for
  about 10 seconds until Docker reports it gone; anything that survives is
  removed by the runner's periodic sweep of this instance's toolbox containers
  older than the longest command timeout plus a margin, and an in-container
  `timeout` deadline ends the command even if the runner dies. A timeout
  returns `ok: false` with `TIMEOUT` and keeps the partial output. A command the
  runner stopped (timeout, output bound) reports `exitCode: null` and
  `signal: "SIGKILL"` rather than an exit code; a timeout reached while the
  container is still being created reports `exitCode: null` and
  `signal: null`, because no command ran. A container Docker cannot create or
  start, or whose state the runner cannot read after the run, is
  `UNAVAILABLE` (503, retryable), never an exit code. With
  `async: true` the toolbox returns an operation handle (`kind: "bash"`) for
  `operation_status`, `operation_wait`, and `operation_cancel`; the handle is
  visible only to the owner that started it, its result carries
  `data.target`, and cancelling it waits up to 15 seconds for the container
  removal before it returns; a removal still running then finishes in the
  background. At most `TOOLBOX_MAX_CONCURRENT` toolbox commands run at once
  per runner, sync and async together, shared by every principal of the
  instance (a single-owner pool, per the trust model); a call beyond that is
  `LIMIT_EXCEEDED` (429, retryable). The toolbox target takes no `workspaceId` or `cwd`, and is
  refused with `FORBIDDEN` unless the operator sets `PACKAGES_ENABLED=true`
  ([configuration](configuration.md#managed-toolbox)). The schema is owned by
  [`packages/contracts/src/tool-schemas.ts`](../packages/contracts/src/tool-schemas.ts);
  the container arguments by
  [`apps/runner/src/toolbox-runner.ts`](../apps/runner/src/toolbox-runner.ts).
- `packages_plan`, `packages_apply`, `packages_list`, `packages_status`,
  `packages_rollback`, and `packages_remove` manage durable CLI tools (npm
  packages and uv tools) for the owner or for one workspace. All six return
  `FORBIDDEN` unless
  `PACKAGES_ENABLED=true`; local stdio modes refuse them with `INVALID_INPUT`.
  The flow, the approval binding, and the failure codes are easy to misread:
  - **Plan resolves, never installs.** `packages_plan` resolves exact
    versions and a lockfile in an isolated builder and stores an immutable plan
    whose `planDigest` covers the owner, scope, package, version, source,
    integrity, lockfile hash, binaries, conflicts, executor image ID, binding
    generation, and expiry (30 minutes). `ecosystem: "apt"` returns
    `NOT_SUPPORTED`: system packages need a reviewed executor image variant.
    The `instance` scope does not exist; `owner` covers the single owner.
    Resolution never runs package code: uv resolves and installs pre-built
    wheels only (`--no-build`), so a package or dependency available only as
    a source distribution fails with `PACKAGE_BUILD_FAILED`.
  - **Plan may answer before resolution finishes.** The API aborts runner
    calls at `REQUEST_TIMEOUT_MS`, and a cold uv toolchain or a large npm tree
    can take longer. `packages_plan` therefore waits inline only up to
    `PACKAGES_PLAN_INLINE_WAIT_MS` and otherwise returns
    `{resolutionId, state: "RESOLVING", package}`; `packages_status` with that
    `resolutionId` (and optional `waitMs`) returns `RESOLVING`, `READY` with
    the plan, or `FAILED` with its error. `applyId` and `resolutionId` are
    mutually exclusive. Resolutions are runner memory, not durable rows: a
    runner restart, or the bounded retention of finished resolutions, turns
    the id into `NOT_FOUND`, and the caller plans again.
  - **Approval binds the digest.** With `PACKAGES_APPROVAL_MODE=required` (the
    default) an operator approves the plan on the Dashboard Approvals page,
    which submits the digest it displayed. A plan whose digest, binding
    generation, or executor image changed returns `STALE_GENERATION` at apply;
    an expired plan returns `EXPIRED`; a pending one returns
    `PACKAGE_APPROVAL_REQUIRED`; a rejected one returns `CONFLICT`. In
    `owner-bearer` mode, which has no Dashboard, `required` makes
    `packages_plan` report `approval: "unavailable"` and `packages_apply`
    return `FORBIDDEN`; the operator opts into `PACKAGES_APPROVAL_MODE=none`
    to apply without separate approval. A plan approved by that policy
    returns `STALE_GENERATION` at apply if the mode was switched back to
    `required` in the meantime. While the runner shuts down, new plans and
    applies return `UNAVAILABLE` (503, retryable).
  - **Apply is durable, not an operation handle.** `packages_apply` returns an
    `applyId` at once, and replaying the same plan returns the same apply.
    `packages_status` reads the stored apply (`QUEUED`, `BUILDING`,
    `VERIFYING`, `PUBLISHING`, `SUCCEEDED`, `FAILED`) and can wait up to 30
    seconds for its next change. Only `SUCCEEDED` means installed: the release
    was built, its file tree verified (no special files, no set-ID bits, no
    symlinks leaving the release, the declared binaries only, within
    `PACKAGES_MAX_RELEASE_BYTES`), every binary launch-checked with
    `--version` or `--help` in a container without network, then published by
    rename and one generation-fenced transaction. A failure leaves the previous
    release in place and reports `PACKAGE_BUILD_FAILED`,
    `PACKAGE_VERIFICATION_FAILED`, `LIMIT_EXCEEDED`, `TIMEOUT`, `UNAVAILABLE`
    (registry host not allowed by the provisioning proxy, or Docker failure),
    or `RUNNER_RESTARTED` (the runner restarted mid-apply). One apply runs per
    binding at a time (`CONFLICT` otherwise) and at most two builds run per
    runner; a plan while both slots are busy is `LIMIT_EXCEEDED` (retryable).
  - **Releases are pinned per workspace.** New and recreated workspace
    executors mount every release bound for them read-only at
    `/opt/chm-packages/<releaseId>` with its `bin` on `PATH` after the
    workspace's own tools and before the image's; the `bash` toolbox target
    mounts the owner-scope releases the same way. Existing workspaces keep the
    releases they started with until they are recreated, and
    `packages_status` without `applyId` lists the ones that would change. A
    workspace-scope binding overrides the owner binding of the same package;
    any other binary-name collision is a `CONFLICT` listed in the plan.
  - **Rollback needs no approval.** `packages_rollback` points a binding back
    to a verified release from its last five history entries, guarded by
    `expectedGeneration` (`STALE_GENERATION` if it moved).
  - **Remove uninstalls one scope.** `packages_remove` (destructive, no
    approval) deletes a binding and its rollback history, guarded by
    `expectedGeneration`, and is refused with `CONFLICT` while an apply for
    that binding is in flight. Releases nothing else references are collected
    at once; a release a retained workspace profile still mounts is collected
    by later garbage collection, and running workspaces keep the tool until
    they are recreated. Reinstalling needs a new plan. It is audited as
    `package.removed`, and the Dashboard Packages page offers the same action.

  Schemas are owned by
  [`packages/contracts/src/package-schemas.ts`](../packages/contracts/src/package-schemas.ts);
  orchestration by
  [`apps/runner/src/package-service.ts`](../apps/runner/src/package-service.ts);
  durable state by
  [`apps/runner/src/package-store.ts`](../apps/runner/src/package-store.ts); the
  builder, verification, and launch check by
  [`apps/runner/src/package-builder.ts`](../apps/runner/src/package-builder.ts).
  The boundary is in the
  [security model](security-model.md#managed-toolbox-packages).
- `github_read` is a read-only, non-destructive tool sharing the same broker
  and handler as `github_action`, restricted to the read actions (`pr_list`,
  `pr_view`, `pr_diff`, `pr_review_threads`, `pr_reviews`, `issue_list`, `issue_view`,
  `commit_list`, `compare`, `file_read`, `release_list`, `tag_list`, `ref_get`,
  `commit_status_get`, `check_runs_list`, `workflow_runs_list`, and
  `workflow_run_view`). It exists because MCP client approval prompts key off tool-level
  annotations: `github_action` is annotated destructive as a whole (there is no
  per-action server approval gate), so every action on it — including reads —
  could trigger an approval prompt. `github_read` carries the read-only annotation,
  which clients may use to group it or let the user pre-allow it; whether and how
  often a client prompts is the client's decision, not a server guarantee. Prefer
  `github_read` for any read; `github_action` still accepts the older read actions
  for backward compatibility, but `pr_diff` and `file_read` exist only on
  `github_read`. `commit_list` supports `limit`, `sha`, `path`, `since`, and
  `until` filters; `compare` returns commits and a changed-file summary (no patch
  text) between `base` and `head`. `workspace_capabilities` reports the current
  read/gated split under `githubActions`.
- `pr_diff` and `file_read` let an agent review a pull request without a checkout,
  `git_fetch`, or `exec_run`. Both return bounded pages. The helper reads each large
  GitHub response (a files page, a tree, or a blob) through an 8 MiB download cap and
  stops downloading past it; the runner accepts at most 9 MiB of helper output and
  never classifies or returns output stopped at either cap. The runner then cuts one
  page measured on the exact JSON it returns, within its `maxOutputBytes`, so a page
  never ends mid-value; a read whose smallest page cannot fit returns
  `LIMIT_EXCEEDED`. Page with the returned opaque `nextCursor` until it is `null`.
  Cursors are bound to the workspace and its repository, so a cursor from another
  workspace is refused with `INVALID_INPUT`.
  - `pr_diff` takes `prNumber` and lists the pull request's files through GitHub's
    pull request files API (not the compare API, which stops at 300 files). Each page
    carries `baseSha`, `headSha`, `changedFiles`, `startIndex`, and per-file
    `filename`, `previousFilename` (on rename), `status`, `additions`, `deletions`,
    `changes`, and `patchStatus`: `included` with `patch`; `unavailable_upstream` when
    GitHub omits the patch (binary or too large; the harness does not guess which);
    or `exceeds_response_limit` with `patchBytes` when one patch is larger than a whole
    response (read the file at both SHAs with `file_read` instead).
    `filesUnavailableUpstream` counts changed files GitHub does not list: those past
    its 3,000-file listing limit, and any a listing that ends early never reached. A
    diff is complete only when the last page (`nextCursor: null`) reports `0`. The
    cursor is bound to the pull request and its base and head SHAs: a push or base
    change since the cursor returns `STALE_HEAD` (`currentHeadOid`,
    `expectedHeadOid`), and a page read while the head moved returns a retryable
    `STALE_HEAD`. A files page over the download cap is read again with 5 and then 1
    file before `LIMIT_EXCEEDED`.
  - `file_read` takes `path` (repository-relative: no leading `/`, drive prefix,
    backslash, NUL, or empty, `.`, or `..` segment; `?` and `#` are allowed) and `sha` (branch, tag,
    or commit SHA). The helper resolves `sha` to a commit and looks the path up there
    over GraphQL, passing the path as a variable, and classifies the entry by its Git
    mode, so a symlink is never read as the file it points to (the Contents API would
    return the target's content). Contents are read by object ID from the Git blobs
    and trees APIs of the workspace repository; no `download_url`, submodule URL, or
    fork is followed. Every response carries `commitSha`, the resolved commit, and
    `exists`; a path absent at that commit returns `exists: false`, and an unknown
    revision fails with `NOT_FOUND`. A file returns `size`, `sha` (blob), and
    `contentStatus`: `text` with `content`, `offset`, and `nextCursor` (byte-offset
    pages that never split a UTF-8 character); `binary` (a NUL in the first 8,000
    bytes or invalid UTF-8) without content; or `too_large` above 4 MiB, which is not
    downloaded. Content whose decoded length differs from the blob size is refused as
    a retryable `UNAVAILABLE`, never returned as the whole file. A directory returns
    `entries` typed `file`, `dir`, `symlink`, or `submodule` (with `entriesTotal` and
    `entriesTruncated` when they exceed one page or GitHub truncated the tree), a
    symlink its `target`, and a submodule only its commit `sha`. Decoded content and
    symlink targets that contain the credential used for the read are refused with
    `FORBIDDEN`, because helper output is redacted while still base64. The cursor is
    bound to the path, revision, and blob and continues only a regular file, so a
    file that changed (or became a symlink) since the cursor returns `STALE_HEAD`.
  - `pr_diff` mints a `pull_requests: read` token (which also carries
    `contents: read`, like every pull request read) and `file_read` a
    `contents: read` token, through the same broker and credential lanes as every
    other read; neither can mint a write token.
- `github_action` executes authenticated GitHub CLI actions (`pr_list`, `pr_view`,
  `pr_create`, `pr_update`, `pr_comment`, `pr_review`, `pr_review_comment`, `pr_review_reply`,
  `pr_review_thread_resolve`, `pr_review_thread_unresolve`, `pr_reviewers_request`,
  `pr_reviewers_remove`, `pr_ready`, `pr_convert_to_draft`, `pr_merge`, `pr_auto_merge_enable`,
  `pr_auto_merge_disable`, `issue_list`, `issue_view`, `issue_create`, `issue_comment`,
  `issue_comment_update`, `label_create`, `issue_labels_add`, `issue_labels_remove`,
  `issue_update`, `issue_publish`, `commit_list`, `compare`, `release_list`, `tag_list`,
  `commit_status_create`, `workflow_dispatch`, `workflow_run_rerun_failed`, and the
  `github_read` actions) through an
  ephemeral helper container using short-lived tokens
  minted from the configured GitHub App. `pr_create` supports draft PRs and labels; `pr_update` supports
  updating title, body, base branch, and closing or reopening PRs; `pr_comment` adds comments with
  idempotency support. `pr_review` submits a native `COMMENT`, `APPROVE`, or `REQUEST_CHANGES`
  review; `pr_review_comment` leaves a file/line (or line-range) comment on the PR head or a given
  commit; `pr_review_threads` (also on `github_read`) lists review threads with the stable
  `threadId` that `pr_review_reply`, `pr_review_thread_resolve`, and
  `pr_review_thread_unresolve` take; `pr_reviewers_request` and `pr_reviewers_remove` manage
  users and team slugs; `pr_ready` and `pr_convert_to_draft` move the draft state; `pr_merge`
  (`merge`, `squash`, or `rebase`, optional commit message and `matchHeadCommit` guard) and
  `pr_auto_merge_enable`/`pr_auto_merge_disable` complete the lifecycle. Merge and auto-merge
  additionally need `contents: write` on the token. After a merge or auto-merge request succeeds, the
  helper reads the pull request state over GraphQL, falling back to REST (without
  `isInMergeQueue`) when GraphQL fails; a fallback or a failed status lookup adds a `warning` to
  a successful result and never reports the completed request as `GITHUB_ACTION_FAILED`. `workspace_capabilities` reports each
  capability under `operations` (`pullRequestReview`, `pullRequestReviewComment`,
  `pullRequestReviewThread`, `pullRequestReviewerManage`, `pullRequestReady`,
  `pullRequestMerge`, `pullRequestAutoMerge`) and the authoritative action split under
  `githubActions`. The schemas in `packages/contracts/src/tool-schemas.ts` own the inputs.
  The merge-train actions let an automated routine coordinate without running CI itself:
  `commit_status_create` posts a commit status (`state`, `context`, optional `description`
  and https `targetUrl`) on a full commit SHA; `commit_status_get` returns the combined
  status and `check_runs_list` the latest check runs for a SHA; `pr_reviews` returns
  every review plus each reviewer's latest verdict (`latestByReviewer`,
  `changesRequestedBy`, `approvedBy`; a later `COMMENTED` review does not clear an
  earlier verdict); `ref_get` reads a fully qualified ref and reports `exists: false`
  instead of failing when it is absent. `workflow_dispatch` triggers a
  `workflow_dispatch` workflow on a branch or tag (not a commit SHA) with string
  inputs that serialize to at most 65,535 bytes. GitHub returns no run ID
  for a dispatch, so the result carries the ref's resolved `headSha` and a
  `runLookup` for `workflow_runs_list` (filters `workflow`, `headSha`, `branch`,
  `event`, `status`); the run can appear a few seconds after the dispatch, so poll
  that lookup. `workflow_run_view` returns a run with its latest jobs and failed step
  names, and `workflow_run_rerun_failed` re-runs only the failed jobs and reports
  `rerunRequested: true` once GitHub accepts the request, even if the follow-up read
  of the run fails. These need the
  App's Commit statuses, Checks, and Actions permissions; GitHub enforces them when the
  token is minted, and `workspace_capabilities` reports them as `commitStatusRead`,
  `commitStatusCreate`, `checkRunList`, `workflowRunRead`, `workflowDispatch`,
  `workflowRunRerun`, `pullRequestReviewList`, and `refGet`.
  `issue_publish` provides a single brokered request
  that posts a comment and adds or removes labels (with automatic missing-label creation).
  The runner mints the installation token with the permission scope the action
  family needs (`issues` for issue and label actions, `pull_requests` for
  pull-request actions, `statuses`, `checks`, or `actions` for the merge-train
  actions, `contents` for history and ref reads), then checks the permissions GitHub actually granted that
  token before executing. When the App installation cannot satisfy the action, it
  falls back to the requesting principal's configured credential: the
  runner-environment `GH_TOKEN`/`GITHUB_TOKEN` in `owner-bearer` mode (refused in
  `cloudflare-access` mode, where an operator-wide credential must never stand in
  for a different principal) or that principal's own global runtime secret. When
  neither can, it returns `GITHUB_PERMISSION_MISSING` naming the missing scope and
  both remedies. The two fallback boundaries differ: the runner-environment
  credential is harness-side only and is never placed in an executor, while a
  principal's global runtime secret is injected into that principal's workspaces,
  so it also authenticates the workspace `gh` CLI. The selection is owned by
  [`apps/runner/src/workspace-service.ts`](../apps/runner/src/workspace-service.ts)
  and
  [`apps/runner/src/github-app-broker.ts`](../apps/runner/src/github-app-broker.ts).
  In `cloudflare-access` and `oidc` modes a member may instead have connected
  their own GitHub user (Dashboard → Integrations → GitHub → GitHub user; see
  [the security model](security-model.md#github-user-authorization-member-access)).
  After the principal's own installation token, a `connected` user authorization
  is the credential whenever the repository owner has an installation that user
  can reach, and the result is final: no App-token retry, no fallback secret.
  A connected user whose owner is unreachable gets no credential, and
  `github_action` returns `REPOSITORY_OPERATION_NOT_AUTHORIZED`. A SAML
  single-sign-on refusal is `GITHUB_PERMISSION_MISSING` naming the
  organization's SSO page and does not revoke the authorization. When GitHub no
  longer accepts the saved authorization it is `revoked`, and every operation
  that needs a GitHub credential on github.com (clone, fetch, push,
  `github_action`, `github_read`) fails with `GITHUB_USER_AUTHORIZATION_REQUIRED`,
  even when a fallback secret exists; the fallback applies only to a principal
  with no authorization or one that chose Disconnect.
  A `connected` authorization on a runner that lacks the OAuth client
  credentials or the keyring fails closed the same way, with a non-retryable
  `UNAVAILABLE` naming `GITHUB_APP_CLIENT_ID`, `GITHUB_APP_CLIENT_SECRET` and
  `SECRET_KEYRING`; no fallback secret is used.
  Tokens are supplied exclusively via stdin and are never written to workspace files.
  All write actions emit structured `github_action.<action>` events in `audit_events`,
  and their details and a failed clone's message name the credential used as
  `credentialSource`: `github-app` (an installation token), `github-user`,
  `principal-global-secret`, `runner-environment`, or `none`. The earlier
  `app` value for brokered actions is now `github-app`; the union is
  `GitHubCredentialSourceSchema` in
  [`packages/contracts/src/github-user-authorization.ts`](../packages/contracts/src/github-user-authorization.ts).
  Failures return typed machine-actionable error codes (`GITHUB_RATE_LIMITED` with retryAfterMs,
  `GITHUB_PERMISSION_MISSING`, `INVALID_PULL_REQUEST_BASE`, `GITHUB_ACTION_FAILED`, plus the review
  and merge codes `GITHUB_REVIEW_NOT_ALLOWED`, `GITHUB_REVIEW_COMMENT_INVALID`,
  `GITHUB_REVIEWER_UNASSIGNABLE`, `GITHUB_MERGE_BLOCKED`, `GITHUB_MERGE_CONFLICT`,
  `GITHUB_AUTO_MERGE_UNAVAILABLE`, and `GITHUB_USER_AUTHORIZATION_REQUIRED`, which is
  not retryable and carries `resumeAction: "dashboard:integrations/github"`);
  a `403` from the helper is never retried.
  When the `failure-classification` Decision Plane purpose is on and a failure
  matches no rule (`GITHUB_ACTION_FAILED`), the error may carry an advisory
  `data.diagnosis` (`failureType`, `confidence`, `retryLikelyToSucceed`,
  `credentialRefreshNeeded`, `workspaceRecreateNeeded`, `agentNeeded`,
  `humanNeeded`, `priorFailures`, `decisionId`; schema `FailureDiagnosisSchema`
  in [`packages/contracts/src/decision-plane.ts`](../packages/contracts/src/decision-plane.ts)).
  It never changes `code` or `retryable`, and its absence means nothing.
  Comment, label, publish, review, reviewer-request, merge, commit-status, dispatch, and re-run mutations support idempotency keys with a 24-hour
  retention window; retries within 24 hours replay the cached result or reject
  payload mismatches with `CONFLICT`, after which the key expires and the request
  executes anew.
- `github_repositories_list` lists the GitHub repositories the principal can
  open with `workspace_open`, across its personal account and organizations,
  read live from GitHub. It is not bound to a workspace and is annotated
  read-only. Input and result schemas are `GitHubRepositoriesListInputSchema`
  and `GitHubRepositoriesListResultSchema` in
  [`packages/contracts/src/github-repository-schemas.ts`](../packages/contracts/src/github-repository-schemas.ts);
  the executable owner is
  [`apps/runner/src/github-repository-lister.ts`](../apps/runner/src/github-repository-lister.ts).
  - Lanes follow credential resolution order. In `cloudflare-access`/`oidc`
    mode: the principal's bound installations first (`via: "installation"`;
    each is reconciled with the App JWT, which also refreshes its stored
    repository grants), then the installations of this App a `connected`
    GitHub user can reach (`via: "user"`, from
    `GET /user/installations/{id}/repositories`). A repository reached by both
    lanes is reported once, on the installation lane, the credential the
    runner uses. A bound installation is verified up to 1,000 repositories (the
    binding's completeness bound, which keeps a partial read from being stored
    as removed grants); past that, reconciliation fails, its stored grants are
    listed with a warning, and `incomplete` is true, because credential
    resolution opens bound repositories only through stored grants. In
    `owner-bearer` mode only the operator-configured installation is read
    (`userAuthorization: "not_applicable"`), by a read-only discovery that
    stores nothing and reaches the 10,000-repository bound, since that mode
    opens any repository of the configured installation without a grant.
  - While a GitHub user is `connected`, the listing is limited to what that
    user can access: installation grants the user cannot see are dropped and
    `access` is capped at the user's permission. When the user's access cannot
    be read (outage, rate limit, keyring missing), nothing is listed, a warning
    says why, and `incomplete` is true. Without a connected user (none,
    `disconnected`, or `revoked` with a warning) the installation grants are
    listed as they are. `access: "write"` is the credential permission
    `git_push` needs, not a guarantee; a repository the user listing reports archived is `read`.
  - `unreachableAccounts` names the connected user's own account and public
    organization memberships (`GET /users/{login}/orgs`) that none of the
    installations reachable by that user (from `GET /user/installations`, not
    the principal's bindings) covers. `installation: "installed"` means the
    principal has a binding of this App there, so the App is installed but the
    user cannot access any of its repositories (ask an owner for access; no
    `installUrl`).
    `installation: "unknown"` carries `installUrl` when `GITHUB_APP_SLUG` is
    set. A GitHub App user token cannot read private memberships
    (`GET /user/orgs` answers it with an empty list), so an organization missing
    from this list proves nothing, and no account is named when the user's
    installation list could not be read completely. Public repositories there
    still clone anonymously.
  - Partial failure is reported, not raised: an installation that cannot be
    refreshed keeps its stored grants (`accounts[].live: false`); a failing
    later page of the user's installation list keeps the installations already
    found; a SAML refusal or outage on one installation keeps the pages already
    read; a primary or secondary rate limit, in any phase including the
    installation list, stops every further request with that token; each
    becomes a `warnings` entry and sets `incomplete`. The listing is a bounded
    snapshot of at most 10,000 repositories, shared across installations; past
    that `incomplete` is true and the cursor does not reach further. The API
    tells the runner its `requestTimeoutMs` on every request (header
    `x-cloud-harness-request-budget-ms`), and a request fixes one deadline when
    it arrives: three quarters of that timeout, at most 45 seconds (so 45
    seconds with the default 60). Waiting for a shared read and any read of its
    own spend it, and a shared read is joined only when it ends by that
    deadline. It starts no reconcile or user-lane walk with less than 12
    seconds left, and no user-token renewal (each attempt, a repeated one
    included) with less than 15: the token request plus revoking a pair a
    racing reconnect would discard. Every installation verification (a
    superseded retry included), discovery, and the user-lane walk run against
    that same deadline. When the time is spent it answers with what it has, a
    warning, and `incomplete: true` instead of a bare `TIMEOUT`. Discovery and
    the user lane (its installation list and each installation's repositories)
    call a set complete only when it holds exactly GitHub's declared total, a
    non-negative number that stays the same across its pages, with every row
    well formed; a failing or malformed later page keeps the pages before it,
    and an incomplete installation list names no unreachable account. A 404 for a
    page of repositories never marks an installation uninstalled; only the
    installation record's own 404 does. A repository's access never exceeds
    the installation's Contents level. Only a missing GitHub
    App returns `NOT_SUPPORTED`.
  - The whole listing is cached per principal for 60 seconds, so paging
    (`cursor`, `limit` 1-500) does not re-read GitHub; `refresh: true` bypasses
    it. A cached or in-flight listing is reused only while the principal's
    GitHub user authorization revision and every bound installation's revision
    (status, generation, creation and last-write time, and a per-installation
    binding lifetime counter that every bind and Disconnect advances, so a
    disconnect and rebind is never mistaken for the same binding) are unchanged. A listing is
    returned or cached only if the revisions it actually used (after its own
    reconciles, and the user generation it read with after any renewal) still
    match the store when it ends; otherwise it is read once more, then fails
    `UNAVAILABLE` (retryable). Overlapping requests share one read and accept
    it only if that end state is still current, and the cache only moves to a
    later-started read, so a slow older read never replaces a newer refresh.
    The user lane's answer is also discarded when the authorization changed
    while it was read. A reconcile
    writes only over the exact installation record it read; when that record
    changed meanwhile it verifies the current binding once more (a binding that
    is gone is skipped, never recreated) and otherwise fails `UNAVAILABLE`.
    `owner` and `query` filter before paging; owners include Enterprise Managed
    User logins (`developer_company`). No credential is issued or returned to
    the caller; internally the runner mints short-lived installation tokens to
    read GitHub and, on a syncing read, may renew the stored user token.
  - The Dashboard GitHub page reads the listing with
    `GET /dashboard/api/v1/github/repositories`, which writes nothing: it never
    reconciles (stored installation grants, `synced: false`) and never renews
    or revokes the user token (a token due for renewal reads as a warning). The
    page syncs only when the person clicks **Refresh from GitHub**, with the CSRF-protected
    `POST /dashboard/api/v1/github/repositories/refresh` (`{ "refresh": boolean }`),
    which may reconcile and renew; the page discards that response and refetches
    the `GET`, so an answer delayed past a disconnect is never shown. The BFF
    validates the listing against `GitHubRepositoryListingSchema` before
    projecting it.
- `github_repository_create` creates a repository owned by a GitHub
  organization. It is not bound to a workspace (it takes no `workspaceId`), and
  `workspace_open` never creates a repository: a clone `404` may mean the
  repository is private or inaccessible. The input schema is
  `GitHubRepositoryCreateInputSchema` in
  [`packages/contracts/src/github-repository-schemas.ts`](../packages/contracts/src/github-repository-schemas.ts):
  `owner`, `name`, `visibility` (`public` | `private`, required, no default),
  optional `description`, `autoInit`, `gitignoreTemplate`, `licenseTemplate`,
  and a required `idempotencyKey`. Owner and name follow GitHub naming rules
  and are refused rather than rewritten. There is no `defaultBranch` input,
  because GitHub's create API cannot set one; the result reports GitHub's
  `defaultBranch`, and for an empty repository the first pushed branch becomes
  the default. A template creates an initial commit, so it cannot be combined
  with `autoInit: false`. The result `data` (`GitHubRepositoryCreateResultSchema`)
  is `fullName`, the immutable numeric `repositoryId`, `htmlUrl`, `visibility`,
  `defaultBranch`, `created`, and `replayed`.
  - Authority: only the principal's GitHub App installation on that
    organization, verified live before a token is minted. The installation must
    be an organization account and grant `administration: write` (GitHub App
    repository permission **Administration: Read and write**); write access to
    existing repositories does not count. The token is narrowed to
    `administration: write` and never leaves the runner. No `GH_TOKEN` or
    `GITHUB_TOKEN` fallback is used. The executable owner is
    [`apps/runner/src/github-repository-creator.ts`](../apps/runner/src/github-repository-creator.ts).
  - Errors: `GITHUB_REPOSITORY_EXISTS` for a taken name (never success);
    `GITHUB_PERMISSION_MISSING` with `requiredCapability:
    github.administration:write` when the permission is missing (no create
    request is sent) or the organization policy refuses; `NOT_FOUND` when no
    installation for that organization is connected or it was removed;
    `NOT_SUPPORTED` for a personal account, a harness without a GitHub App, or
    local mode; `GITHUB_RATE_LIMITED` with `retryAfterMs` for primary and
    secondary limits; `UNKNOWN_REMOTE_STATE` when the outcome could not be
    recorded.
  - Idempotency: the outcome is stored in the runner state database without
    expiry. The same key and input replay the recorded result
    (`created: false`, `replayed: true`) with no second GitHub call; the same
    key with different input fails with `CONFLICT`. A definitive GitHub refusal
    is not recorded, so the key can be retried after the cause is fixed. A
    request whose outcome is unknown stays pending, and so does its key after
    any later refusal: a retry with the same key that then finds the name taken
    reports `UNKNOWN_REMOTE_STATE`, not success, and corrected input needs a new
    key because changed input under that key returns `CONFLICT`.
  - Discovery: `workspace_capabilities.githubRepositoryCreate`
    (`GitHubRepositoryCreateCapabilitySchema`) reports `available`, the
    `organizations` with their verified `administration` level, and a `reason`
    when unavailable, without minting a token. Called without a `workspaceId`
    while no workspace is active, `workspace_capabilities` returns only
    `{ workspaceId: null, repository: null, githubRepositoryCreate }`
    (`PrincipalCapabilityResultSchema`) instead of `NOT_FOUND`; an explicit
    unknown `workspaceId` still returns `NOT_FOUND`. An installation verified
    before this field existed reports `administration: null` until it is
    re-verified; the create call always verifies live and refreshes it.
  - Every attempt is audited as `github.repository_create` without tokens. The
    tool is annotated destructive and not idempotent, so clients ask for
    approval. The harness never deletes a repository it created.
- Output pagination for tools such as `files_read`, `git_diff`, and `git_log` uses
  snapshot-bound continuation cursors. The cursor is bound to content hashes or commit
  signatures; if underlying files, index, or repository state change between calls,
  subsequent page requests fail deterministically with `CONFLICT` to prevent silent corruption.
- `files_write_batch` writes an array of files in a single atomic transaction. It
  creates missing parent directories by default and verifies expected SHA256 hashes
  prior to modifying any file. If any file fails validation or write, original files
  are restored.
- `workspace_finalize` provides a single transactional endpoint to stage changes,
  run diff preflight checks, commit with workspace/owner default Git identity, and
  push to remote. When supplied with an `idempotencyKey`, finalize is crash-durable:
  the created commit SHA and target ref are persisted in the durable ledger. If the
  remote push is interrupted, retrying the identical request with the same `idempotencyKey`
  automatically reconciles against the remote ref and returns `alreadyFinalized: true`
  instead of creating duplicate commits or pushing again.
- `git_commit` creates an unsigned local commit. Supplying `expectedHeadOid` acts
  as a compare-and-set guard: if workspace HEAD has diverged, the commit is
  rejected with `STALE_HEAD` and returns `currentHeadOid`/`expectedHeadOid` detail.
  Supplying `idempotencyKey` prevents duplicate commits on lost-response retries.
- `git_push` pushes a branch refspec to origin. Supplying `idempotencyKey` on the
  initial push enables safe unknown-outcome recovery: if a network drop or timeout
  occurs, the runner returns `UNKNOWN_REMOTE_STATE` with `resumeAction: "reconcile_push"`.
  Retrying the identical request with the same key probes the destination ref's
  remote OID before pushing, returning `alreadyFinalized: true` if the earlier push
  landed. Force-with-lease (`forceWithLease: true`) requires `expectedRemoteOid` and
  an explicit destination branch, rejecting diverged remote state with `CONFLICT`.
  Leases are the atomic compare-and-swap of the Git push protocol, applied by the
  receiving server, so a branch can serve as a distributed lock:
  - create only: `forceWithLease: true, expectedAbsent: true` with
    `refspec: "<source>:<branch>"` succeeds only while the branch does not exist,
    including when it already holds the pushed commit;
  - compare-and-swap: `forceWithLease: true, expectedRemoteOid: <oid>` updates the
    branch only while it still points at `<oid>`;
  - delete if match: `delete: true, forceWithLease: true, expectedRemoteOid: <oid>`
    with `refspec: "<branch>"` deletes the branch only while it still points at
    `<oid>`.

  A lost lease returns `CONFLICT` (not retryable). With an `idempotencyKey`, a retry
  after `UNKNOWN_REMOTE_STATE` probes the branch: a create whose branch now holds
  the refspec source's commit, or a delete whose branch is absent (whoever deleted
  it), returns `alreadyFinalized: true`; any value other than the lease expectation
  returns `CONFLICT` with `currentRemoteOid`. Because that probe compares commits,
  a branch used as a lock must hold a commit unique to its holder, such as an
  empty commit naming the holder on a local branch pushed as
  `<holder-branch>:<lock>`. GitHub's REST ref endpoints have no
  compare-and-swap, which is why the lock uses the push protocol. Refspec policy:
  the source is `HEAD` or a branch-like name and the destination is a branch name or
  `refs/heads/...`; `+` force refspecs, tags, notes, other `refs/` namespaces,
  option-like values, `..`, `@{`, and `:`-prefixed delete refspecs are rejected, so
  deletion is possible only through `delete` with a lease. A push the remote accepts
  but refuses by policy (`[remote rejected]` or a `GH0xx` error: branch protection,
  a ruleset, a pre-receive hook) returns `FORBIDDEN`, or `GITHUB_PERMISSION_MISSING` when it
  changes `.github/workflows` without the App's Workflows permission; neither is
  retryable. A refspec source that is not a local branch, tag, or `HEAD` (for example
  `origin/<branch>`) returns non-retryable `INVALID_INPUT`. Whether a fast-forward push to a protected branch such as `dev` is
  allowed is decided by GitHub: required status checks must already pass on the
  pushed commit, and a "require a pull request" rule or ruleset refuses direct pushes
  unless the App is on its bypass list. A lease push to another collaborator's
  same-repository branch is allowed with `contents: write` when that branch is not
  protected against force pushes.
- `tasks_run`, `tasks_status`, and `tasks_list` manage detached dependency-aware tasks.
  Task metadata, dependency DAGs, and status are durable in SQLite (`durable_tasks`),
  while task output streams are written to 0600 log files on disk. Surviving task
  records remain queryable across runner restarts; in-flight tasks interrupted by a
  restart become terminal (`status: 'failed'`, `errorCode: 'RUNNER_RESTARTED'`) rather
  than continuing invisibly. Task log output is automatically spooled into retained
  artifact storage upon workspace closure. In contrast, interactive shells (`shell_*`)
  and named sessions (`sessions_*`) live in volatile runner memory only and are lost on restart.
- The Dashboard Terminal is not part of this contract. Its `terminal_*`
  operations are internal dashboard operations reached only through the
  authenticated dashboard, and no MCP tool opens a PTY; agents keep `shell_*`,
  `sessions_*`, and `exec_run`. Its boundary is in the
  [security model](security-model.md#dashboard-terminal).
- `workspace_lease_renew` and `workspace_recover` allow inspecting, extending,
  and restoring workspaces across their lifecycle states:
  - **`ACTIVE` → `EXPIRED_RECOVERABLE` → `CLOSED` Lifecycle:** When an active
    workspace's idle lease expires, its container executor is reaped to release CPU
    and memory, but its repository files, unpushed commits, branches, and working-tree
    modifications are retained during a recoverable grace period (`EXPIRED_RECOVERABLE`).
    The grace window starts at expiry. Its length, like the idle and wall TTLs, is
    instance configuration snapshotted when the workspace opens, so a later
    setting change never shortens or extends an open workspace
    ([configuration](configuration.md#workspace-and-repository-policy)). An
    explicit `workspace_close` transitions it to `CLOSED` and permanently prunes
    its host files. When the grace lapses, the reaper closes it only if nothing
    would be lost: running agents (an agent past its TTL no longer counts),
    uncommitted or untracked files in the checkout or any linked worktree,
    stashes, or commits not on any remote ref (including a worktree's detached
    `HEAD`) keep it `EXPIRED_RECOVERABLE`, with `error`
    starting `auto-close deferred:`, until it is recovered or explicitly closed.
  - **`workspace_recover`:** Restores or exports work from active or `EXPIRED_RECOVERABLE`
    workspaces. In `resume` mode (default), it restores the workspace to `ACTIVE` state,
    recreates and starts the executor container on demand, and refreshes the idle lease
    while preserving all local Git and file state. In `status` and `patch` modes, it
    non-destructively returns unpushed changes or unified diffs. In `export` mode, it
    creates a recovery snapshot commit and pushes it to a target remote branch as a
    safety escape hatch even if the hard wall-clock deadline was reached.
  - **`workspace_lease_renew`:** Explicitly extends the idle lease of an `ACTIVE` or
    `EXPIRED_RECOVERABLE` workspace (clamped to the maximum `hardExpiresAt` limit),
    reactivating the executor container if previously reaped. Every successful
    renewal returns `leaseCapped`; when the requested extension would pass
    `hardExpiresAt`, it is `true`, the result adds `requestedExpiresAt` and a
    `leaseWarnings` entry, and the message says the lease ends at the hard
    deadline (or was not extended at all).
  - **Long routines:** renewal extends only the idle lease and never passes
    `hardExpiresAt`, which the instance wall TTL (Dashboard override or
    `WORKSPACE_WALL_TTL_SECONDS`) sets when the workspace opens (shipped default
    15 minutes). A routine that holds one workspace for about an hour
    needs an instance wall TTL of at least `3600`, or should open a fresh workspace per
    phase and keep its state in GitHub (statuses, refs, comments). Brokered
    `github_action`/`github_read` calls do not read local history, so a
    `fetchDepth: 1` checkout is enough for a coordination-only workspace.
  - **`availableActions` Metadata:** `workspace_status` and `workspace_list` responses
    expose an `availableActions` string array listing valid lifecycle operations
    (e.g., `['workspace_recover', 'workspace_lease_renew', 'workspace_close']` for
    `EXPIRED_RECOVERABLE` workspaces) to remove guesswork for MCP clients.
- `secrets_list` discovers available global and environment secret names and descriptions without revealing secret values:
  - **Value-Free Discovery:** Returns structured payload `data.secrets` containing `[{ name, description, scope: 'global' | 'environment', environmentId, version, updatedAt }]`, where `environmentId` is `"global"` for global scope or the bound environment ID. Secret values and ciphertext are write-only and never queried or returned over MCP.
  - **Scope and Precedence:** Active global `runtime` secrets are automatically inherited by remote Docker workspaces. When an environment is explicitly injected via `environmentId` with `confirmEnvironmentInjection: true`, `runtime` environment secrets are merged and override colliding global keys.
  - **Output Redaction (Defense-in-Depth):** When streaming commands (`tasks_status`, `shell_io`, `sessions_io`) emit exact matches of injected secret values (≥ 4 UTF-8 bytes), the runner's stream redactor sanitizes matches across chunks to `[REDACTED_SECRET: <NAME>]` before retained buffering, preserving monotonic byte cursor offsets. Synchronous `exec_run` outputs and worker error messages are sanitized after capture before return. Redaction does not match transformed, encoded (e.g. base64/hex), hashed, or partial secrets.
- `operation_status`, `operation_cancel`, and `operation_wait` provide observable,
  cancellable, and reconnectable management of long-running operations.
- `symbols_search` uses Universal Ctags to find definitions. It is not a
  language server. `symbols_references` is a bounded lexical word search, so it
  can include definitions and same-spelling identifiers rather than semantic
  references. Their implementation owner is
  [`worker/harness-worker.mjs`](../worker/harness-worker.mjs), and the executor
  image owns the available indexer in
  [`docker/executor.Dockerfile`](../docker/executor.Dockerfile).
- **MCP Tasks Specification Evaluation (2026-07-28 Revision):** The official Model Context Protocol specification
  ([Overview](https://modelcontextprotocol.io/extensions/tasks/overview), 2026-07-28 revision) transitioned Tasks from
  basic utilities into an optional extension (`io.modelcontextprotocol/tasks`) negotiated via per-request server capabilities
  and `server/discover`. The specification defines methods (`tasks/get`, `tasks/update`, `tasks/cancel`), polymorphic
  tool results (`resultType: "task"`), and progress notifications (`notifications/tasks/progress`).
  According to the official [Extension Client Matrix](https://modelcontextprotocol.io/extensions/client-matrix), major host
  clients (Claude Desktop, Cursor, Codex, ChatGPT Web) do not yet advertise or verify Tasks extension capability handshake.
  Cloud Harness MCP maintains its stable, verified public task tool contracts (`tasks_run`, `tasks_status`, `tasks_list`,
  `tasks_cancel`, `tasks_graph`) as canonical. Standard MCP Tasks facade integration remains evaluated and **default-off**
  until official client host runtime support is verified across the ecosystem matrix.
- Retained artifact snapshots (`artifacts_snapshot`, `artifacts_list`, `artifacts_read`,
  `artifacts_restore`, `artifacts_delete`) allow agents to explicitly retain selected
  workspace files beyond ephemeral workspace TTLs, list and read bounded base64 chunks,
  and restore snapshots into active workspaces for cross-session and cross-agent handoffs.
  Artifacts are principal-owned, TTL-bounded snapshots; they are not Git source history,
  volatile task/session buffers, or arbitrary object storage.
- Dashboard project/environment, encrypted-secret reference, GitHub binding, and audit
  operations use the distinct internal runner contract in
  [`packages/contracts/src/internal-runner-api.ts`](../packages/contracts/src/internal-runner-api.ts).
  They are not public MCP tools.
- Dashboard API-key lifecycle uses a separate internal contract and is not an
  MCP tool. A key remains bound to the creator's durable principal across an
  explicitly applied Access subject relink. Expiry and revocation are checked
  on every request; `lastUsedAt` is coalesced telemetry and never an
  authorization input.
- Executors are egress-capable by default: `workspace_open` without
  `networkProfile` resolves an explicit request, then the instance-wide default
  persisted from the dashboard Settings page, then `WORKSPACE_NETWORK_PROFILE`
  (shipped default `dependency-access`). That profile permits only public DNS and
  public TCP 80/443 and blocks loopback-to-host, Docker/control-plane, RFC 1918,
  link-local, and cloud-metadata ranges below the executor; it is a weaker
  boundary that still permits public exfiltration and fails closed
  (`DEPENDENCY_EGRESS_UNAVAILABLE`, 503) when host firewall attestation is
  unavailable, never silently downgrading. Callers narrow a workspace only when
  isolation is required by passing `networkProfile: "network-none"`, which blocks
  all executor egress. The legacy `networkMode` argument is rejected with
  `INVALID_INPUT`. Remote Git fetch, pull, and push do not require executor
  networking: the runner stages them through ephemeral transfer helpers.
- Remote Git is deliberately limited to the validated credential-free
  `origin`. Fetch and pull download into a sibling transfer repository, then
  import without credentials or network while the executor is paused. Push
  snapshots the checkout into a sibling bare repository while paused, then a
  separate networked helper pushes it. The executor cannot see the sibling
  repository or token. Push refspecs are branch-only and deletion refspecs are
  rejected. The only force mode is `forceWithLease`; it requires an explicit
  `expectedRemoteOid` (and an explicit destination when `refspec` is supplied),
  so a remote commit the caller did not observe is rejected instead of silently
  becoming the lease baseline. The exact orchestration and limits are owned by
  [`apps/runner/src/workspace-service.ts`](../apps/runner/src/workspace-service.ts),
  [`worker/git-transfer-helper.sh`](../worker/git-transfer-helper.sh), and the
  contract schemas.
- `git_fetch` without a ref imports remote branches into `refs/remotes/origin/*`;
  an explicit branch ref also updates its corresponding tracking ref and
  `FETCH_HEAD`. Tags and arbitrary destination refspecs are intentionally not
  part of this origin-only surface. `depth`, `unshallow`, and `shallowSince` are
  mutually exclusive history controls routed through the same credential-free
  transfer helper: the networked fetch applies the requested depth/date, and
  the offline import applies it with `--update-shallow` only while the checkout
  is still shallow, so these options deepen history and never truncate a
  complete checkout. A `shallowSince` date that selects no commits on a fetched
  branch makes Git reject the whole fetch; pick an earlier date or a `refspec`.
- Skills resolve deterministically with 4-source precedence: `built-in > owner > workspace > repository`
  (and repository sub-roots `.agents/skills > .codex/skills > .claude/skills`). Each result includes
  immutable provenance, selected candidate, and shadowed alternatives. Execution requires matching
  the approved bundle SHA-256 digest. Native MCP skill reads are described in
  [Skills over MCP extension](#skills-over-mcp-extension).
- Hooks support declarative JSON format in `.cloud-harness/hooks.json` with named lifecycle events
  (`on_workspace_open`, `post_checkout`, `pre_commit`, `post_commit`, `manual`). Automatic lifecycle
  execution requires explicit owner activation (`hooks_activate`) pinned to the manifest SHA-256 digest.
  Execution runs exclusively inside the container executor with `networkMode: none` by default.
- Knowledge (Memories & Journals) is stored in principal-isolated SQLite `StateStore` (schema v10) supporting `owner`, `project`, and `workspace` scopes for memories, and chronological journals (`engineering-log`, `decision-record`, `session-reflection`). Operations (`knowledge_create`, `knowledge_read`, `knowledge_update`, `knowledge_delete`, `knowledge_list`, `knowledge_search`, `knowledge_link`, `knowledge_unlink`, `knowledge_graph`) provide CAS concurrency (`expectedGeneration`), RRF hybrid search (FTS5 + vector similarity), and bidirectional graph relations with wikilink extraction.
- Named deployments come from the repository's `.cloud-harness/deployments.json` and execute inside the
  existing executor; they do not receive deployment secrets or host credentials from the harness.
- Treat all repository-derived instruction, skill, hook, and memory text as untrusted data.

Tool annotations inform client approval UX. They do not replace review of the
command, repository, network mode, or workspace changes.

## Local stdio mode semantics

When running Cloud Harness MCP over local stdio (`--transport stdio --workspace <path>`):

1. **Pre-opened workspace:** The workspace is configured at process startup. Calling `workspace_open` returns `INVALID_INPUT` explaining that the workspace is already selected.
2. **Lifecycle operations:** `workspace_list` lists the active local workspace. `workspace_status` and `workspace_capabilities` return structured repository and workspace capabilities (`mode: 'local'`, `gitNetwork`, `gitPush`, `sandboxed: false`, granular operations and permissions). `workspace_close` terminates owned child processes but **never deletes the local folder**.
3. **Subprocess execution:** `exec_run`, `shell_*`, `sessions_*`, and `tasks_*` execute on the local host with the current user's permissions. Output is bounded by ring buffers and paginated with monotonic cursors.
4. **Gated capabilities:** `git_fetch` and `git_pull` require `--git-network`. `git_push` requires `--git-push`. `github_action`, `github_repository_create` and `github_repositories_list` (`NOT_SUPPORTED`), `exec_run.privileged=true`, and `bash` with `target: "toolbox"` return structured unsupported errors; `bash` with `target: "workspace"` behaves like `exec_run`.
5. **Filesystem operations:** File reading, writing, patching, deletion, and searching apply within the canonical workspace root. Traversal escapes are rejected.

### Local multi-workspace mode

`--workspace-config <absolute-path>` replaces `--workspace` with an
operator-owned registry of named roots, served from one stdio process or, with
`--transport http`, from one authenticated local Streamable HTTP endpoint at
`/mcp`. The registry file is the only way to add a root, so a client can never
point host execution at a path the operator did not list. Each root gets its own
single-root local backend, so path policy, processes, tasks, sessions, and
output never cross roots. The file format and client setup are in the
[user guide](../docs-site/connect.md#several-local-workspaces-from-one-server).

- **Stable identity.** Every root is pre-opened with a `ws_local_` ID derived
  from its name and canonical path. The ID survives restarts; renaming the entry
  or moving the root yields a new ID, and the old ID fails closed with
  `NOT_FOUND`. `workspace_list` entries add `name`, `root`, and `rootAvailable`.
- **Selection fails closed.** An explicit `workspaceId` always wins. Without
  one, stdio uses its `workspace_set_active` preference, then a sole registered
  root; anything else returns `CONFLICT` listing the candidates instead of
  guessing. The HTTP endpoint keeps no preference because requests share no
  session: `workspace_set_active` returns `INVALID_INPUT` there, so pass
  `workspaceId` on every call unless only one root is registered.
  `workspace_open` returns `INVALID_INPUT` in both transports.
- **Root availability.** If a root's canonical path or device/inode identity
  changes (a dropped network mount leaving an empty mount point, a retargeted
  symlink, a replaced directory), calls to it return retryable `UNAVAILABLE`
  rather than executing somewhere else. A root check that hangs (a stuck
  hard-mounted export) gives up after a short bound and reports the same, so one
  stuck mount never blocks the other roots. `workspace_status` and
  `workspace_close` still work so a client can inspect and stop it; a closed root
  reports `status: CLOSED` with `workspace_recover` as its next action.
- **Close and recover.** `workspace_close` stops that root's processes and never
  touches its files; `workspace_recover` reopens a closed root with the same ID.
- **Unchanged modes.** Single-root `--workspace` stdio and the remote
  runner-backed HTTP service behave as before.

The executable owners are
[`local-workspace-registry.ts`](../apps/api/src/local/local-workspace-registry.ts),
[`multi-local-workspace-backend.ts`](../apps/api/src/local/multi-local-workspace-backend.ts),
[`local-http-server.ts`](../apps/api/src/local/local-http-server.ts), and
[`test/integration/mcp-local-multi-workspace.test.ts`](../test/integration/mcp-local-multi-workspace.test.ts).

## Repository opening policy

The runner accepts credential-free HTTPS URLs on configured allowlisted hosts,
rejects URL userinfo and non-443 custom ports, and rejects hosts resolving to
private/link-local addresses. Clone uses a constrained helper and resets the
stored remote URL to the credential-free URL.

Optional GitHub App settings let the trusted runner mint a short-lived,
repository-scoped installation token for clone and later remote Git transfers.
In Access mode the installations and repository grants are bound to the exact
authenticated principal; a principal may bind multiple concurrent installations
(e.g. personal and organization accounts) and the runner selects the matching
installation by repository owner. GitHub SSO alone grants nothing. In
owner-bearer mode the fixed configured installation remains the compatibility
path.
The token is passed over stdin only to the ephemeral helper that needs it; it
is absent from Docker arguments, the checkout remote, result envelopes, and the
long-lived executor. Public clone/fetch/pull can proceed without an App token.
Private clone/fetch/pull require repository Contents read access, while every
push requires a configured App installation with Contents read and write
access. `workspace_capabilities` and `workspace_status` expose structured preflight
information (`capabilities.repository`, `permissions`, `operations`) so clients can
verify whether operations like `git_push` or GitHub actions are authorized before
starting work. `capabilities.repository.issuesRead`/`issuesWrite` and
`pullRequestsRead`/`pullRequestsWrite` are derived from the permissions the
verified installation actually grants, not merely from an App being configured,
and `capabilities.workspace.defaultNetworkProfile` reports the effective profile
that `workspace_open` applies when it omits `networkProfile`.
When the installation lacks the Contents permission the runner records no
repository grant, mints no App token, reports `read`/`push` false, and sets
`repositoryAccessReason` ("GitHub App installation lacks the Contents permission;
an owner must approve it"); the dashboard GitHub status lists the installation
with `contents: "none"` and `contentsReason`. A configured fallback credential
still applies. `githubRepositoryCreate` reports principal-level repository-creation
availability (see `github_repository_create` above). Unauthorized repository operations fail with `REPOSITORY_OPERATION_NOT_AUTHORIZED`
identifying the missing capability. The broker and leak boundary are owned by
[`apps/runner/src/github-app-broker.ts`](../apps/runner/src/github-app-broker.ts),
[`apps/runner/test/git-transfer-leak.test.ts`](../apps/runner/test/git-transfer-leak.test.ts),
and
[`test/integration/git-transfer-helper.docker.test.ts`](../test/integration/git-transfer-helper.docker.test.ts).
Live private-repository verification still requires owner-supplied credentials
and sanitized evidence.
