# Connection and normal workflow

Part of the [MCP usage and tool semantics](../mcp-api.md).

## Connection

The current operator deployment has two Streamable HTTP endpoints:

- `https://harness.zuey.me/mcp` for Cloudflare Access Managed OAuth through
  GitHub or Google, where Access is the OAuth authorization server
  ([how the lane works](../security/authentication.md#inbound-mcp-oauth-cloudflare-access-is-the-authorization-server)); and
- `https://api.harness.zuey.me/mcp` for static-header clients using a
  dashboard-managed API key as `Authorization: Bearer <key>`.

The lanes are intentionally non-interchangeable. Managed keys are accepted
only through the fixed Worker gateway; the hidden origin path is not a client
endpoint. `owner-bearer` remains the default authentication contract for
separate private deployments. The
recommended client routes are in the
[README](../../README.md#connect-from-ai-clients). Do not treat implementation or
configuration as proof that a specific client has completed live OAuth.

The canonical public tool names are the `RunnerOperationSchema` values in
[`packages/contracts/src/runner-api.ts`](../../packages/contracts/src/runner-api.ts).
Inputs, bounds, annotations, and defaults are owned by
[`packages/contracts/src/tool-schemas.ts`](../../packages/contracts/src/tool-schemas.ts).
Results use the stable envelope defined in
[`packages/contracts/src/mcp-results.ts`](../../packages/contracts/src/mcp-results.ts):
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
[`packages/contracts/src/api-key-api.ts`](../../packages/contracts/src/api-key-api.ts).

### Tool profiles

`/mcp` (and the workspace-bound endpoint) accepts `?profile=core` or
`?profile=full`. `full`, the default when the parameter is absent, lists the
same tool set as before, and no parameter and `?profile=full` give identical
`tools/list` payloads, pinned going forward by
[`apps/api/test/mcp-tool-profiles.test.ts`](../../apps/api/test/mcp-tool-profiles.test.ts).
The release that added profiles also changed that payload additively: on
`workspace_open`, `shell_open`, `sessions_open`, and `tasks_run` the
`idempotencyKey` became optional with a new description, `agent_spawn`'s
`profileId` became optional with a new description, and remote endpoints now
advertise the workflow prompts and three context resource templates
([prompts and context resources](skills-apps-and-prompts.md#prompts-and-workspace-context-resources)).
`core` lists the curated `CORE_PROFILE_TOOL_NAMES` from
[`packages/contracts/src/tool-profiles.ts`](../../packages/contracts/src/tool-profiles.ts)
(workspace, file, shell, finalize, operation, and agent essentials) plus
`tools_discover`, which pages through the tools the session does not list,
filtered by words or domain (the tool-name prefix before the first
underscore), each with a one-line summary. Prefer `core` for clients that
spend context on every listed tool: its `tools/list` payload is about an
eighth of `full`'s.

A profile is presentation only. Every registered tool stays callable by name
under either profile, through the same handler and with the same
authorization, so an unlisted tool the session is not granted is still
refused at `tools/call`. `tools_discover` omits automation tools the session's
scopes or the automation switch rule out; tools gated by a runner feature
switch are listed and answer `FEATURE_DISABLED` when called. A repeated, empty,
or unknown `profile` value is refused with HTTP 400 `invalid_profile` before
any MCP processing; the managed API-key gateway forwards only an exact
`profile=core` or `profile=full`. Clients that ignore the parameter keep the
`full` surface.

### MCP gateway

A second composition root, `https://<host>/mcp-gateway`, exposes five
meta-tools over a principal-scoped registry of downstream MCP servers. It is a
distinct surface with its own tool list and its own contracts; it is not a mode
of `/mcp`. Static-header clients reach it through the managed API-key lane at
`https://api.harness.zuey.me/mcp-gateway`. The semantics of
every `/mcp` tool above are unchanged by its presence. See the
[MCP gateway](../mcp-gateway.md) for the registry, credential references,
permissions, traces, transports, and how each credential lane reaches it,
including downstream OAuth.

A gateway call to a downstream server configured for OAuth that has no usable
grant returns `ok: false` with error code `AUTHORIZATION_REQUIRED` (part of
`ErrorCodeSchema` in
[`packages/contracts/src/mcp-results.ts`](../../packages/contracts/src/mcp-results.ts)).
It is not retryable: no tool call can complete the authorization, and the
gateway never opens a browser. The owner must Connect or Reauthorize the
server from the dashboard, then retry. This downstream OAuth is independent
of the Managed OAuth lane that authenticates the client to Cloud Harness.

## Normal workflow

1. Call `workspace_open` with a credential-free HTTPS repository URL, an
   optional ref, and, when a lost response may be retried, a fresh idempotency
   key. To inject a retained dashboard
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
   `kitLocks` installs the kit-owned skills an `agentkit.skill-lock/v1` lock
   records, at the locked kit versions, when the operator enables
   `ENABLE_KIT_LOCK_INSTALL`. A lock installs whole or is refused with
   `INVALID_INPUT`; a locked skill the kit version lacks fails with `NOT_FOUND`.
   SkillX personal kit locks are validated but refused until agentkit.best
   sign-in exists ([ADR 0008](../adr/0008-agentkit-best-identity-kits-and-vault.md)).
   When the owner set launch defaults on a Project, `workspace_open({ projectId })`
   replaces all of the above with one call; see
   [Project launch defaults](workspaces.md#project-launch-defaults).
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
  On `workspace_open`, `shell_open`, `sessions_open`, and `tasks_run` the key
  is optional: when it is omitted the server (the runner, or the local
  backend) generates one after validation (the
  `GENERATED_IDEMPOTENCY_KEY_OPERATIONS` list in
  [`packages/contracts/src/tool-schemas.ts`](../../packages/contracts/src/tool-schemas.ts)),
  so a retry without a key is a new operation that opens a second handle.
  Pass a key whenever a lost response could be retried. A caller key keeps
  its strict format. `agent_spawn` and `agent_message` still require a key,
  because they spend model budget and a retry after a lost response must not
  start a second agent or deliver a message twice; so do multi-step, external,
  and owner-configuration operations (for example `workspace_repos_finalize`,
  `github_repository_create`, `workspace_repo_add`, `model_profile_create`).
  For `workspace_open`, an omitted `networkProfile` resolves through the
  instance default and is a different parameter from an explicit
  `network-none`; reusing a key across the two returns `CONFLICT` instead of
  replaying a workspace opened under another profile.
- Git mutations (`git_commit`, `git_push`, `workspace_finalize`) take the key
  on the initial attempt and reuse it to reconcile an unverified outcome (e.g.
  `UNKNOWN_REMOTE_STATE`). A same-key replay reporting `alreadyFinalized: true`
  is confirmed success.
- `files_write_batch` and idempotency-enabled `github_action` mutations
  (`pr_create`, `pr_comment`, `issue_comment`, `issue_labels_add`, `issue_publish`, `pr_review`,
  `pr_review_comment`, `pr_review_reply`, `pr_reviewers_request`, `pr_merge`,
  `pr_auto_merge_enable`) replay
  their cached result within their configured retention window (GitHub action
  idempotency records expire after 24 hours).

## Error remediation

A failed result may carry `error.remediation` (`ToolRemediationSchema` in
[`packages/contracts/src/mcp-results.ts`](../../packages/contracts/src/mcp-results.ts)):
a `kind` (`owner_approval`, `refresh_and_retry`, `reduce_request`,
`authorize`, `configure`, `wait_for_operation`, or `wait_for_approval`), a
fixed `summary`, and optionally a `suggestedCall` (a tool name with
schema-checked arguments such as the call's own `workspaceId` or
`operationId`), `waitOperationId`, `waitApprovalId`, and a
relative `dashboardUrl` from `REMEDIATION_DASHBOARD_PATHS`. The mapping from
error code and tool is owned by
[`apps/api/src/mcp-remediation.ts`](../../apps/api/src/mcp-remediation.ts) and
covers approval-required codes, `STALE_HEAD`, `STALE_GENERATION`, `CONFLICT`,
`LIMIT_EXCEEDED`, the authorization-required codes, a `TIMEOUT` on a known
operation, a `TIMEOUT` of `operation_wait` on an approval
(`wait_for_approval`) or an agent (`wait_for_operation`), and
`resumeAction: "dashboard:models"`. The text content repeats it
as `Next step [kind]: …`, `Suggested call: …`, and `Dashboard: …` lines.

Remediation is additive and advisory. It never repeats the error message, so
nothing a repository or runner wrote reaches it; `dashboardUrl` appears only
where the instance serves the operator Dashboard and never carries an ID,
token, query string, or host. It is a path on the harness origin (the host that
serves `/mcp` and `/dashboard`), so resolve it there. A managed API-key session
reaches the harness through the edge host, which serves no Dashboard, so its
results carry no `dashboardUrl`. An existing remediation from the runner is kept
as is. Retrying is still the caller's decision: follow `retryable` and the
idempotency rules above.

## Runner failures and batch callers

A tool failure is a result, never a protocol error: the call returns
`isError: true` with the `ToolResult` envelope in `structuredContent`. Clients
must read `structuredContent.error.code` and `retryable`, and must not map a
failed result to an argument error. When the API cannot get a usable answer
from the runner, [`runnerFailure`](../../apps/api/src/runner-client.ts) types the
cause instead of reporting every failure as an outage:

- A refused connection or an HTTP error without a runner answer (a proxy's 502)
  is a retryable `UNAVAILABLE` with `retryAfterMs` (the response's
  `Retry-After`, capped, or a default). A refused request was not delivered.
- A connection lost mid-request, including one that drops while the answer is
  being read, is also a retryable `UNAVAILABLE`, but the runner may have
  applied the operation: re-read the state before retrying a mutation.
- The API's request deadline is a retryable `TIMEOUT`; a caller cancellation is
  a non-retryable `CANCELLED`.
- A successful HTTP response that does not match the runner contract is a
  non-retryable `INTERNAL_ERROR` (API and runner versions differ), never a
  runner outage. So is the runner refusing the API's credential (401/403: the
  API and runner tokens differ), which no retry fixes.

Each call is independent, so one failed call in a concurrent batch does not
affect the others. Collect batch results with `Promise.allSettled` (or check
each result's `ok`), retry only the failed reads after `retryAfterMs`, and keep
concurrency small: the runner does not queue or limit parallel calls.
