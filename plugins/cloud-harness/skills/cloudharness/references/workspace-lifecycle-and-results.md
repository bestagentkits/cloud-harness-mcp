# Workspace lifecycle, results, and recovery

Workspace IDs are opaque and owner-bound. A principal may hold concurrent workspaces up to the configured `MAX_ACTIVE_WORKSPACES_PER_OWNER` limit; close or TTL expiry removes them. Pass `workspaceId` on each operation when more than one workspace is counted, otherwise ambiguous implicit targeting returns `CONFLICT`.

## Local workspaces

A local server runs as its host user; path confinement is not a sandbox. Single-folder (`--workspace`) and multi-folder (`--workspace-config`) servers pre-open operator-registered folders; no tool adds one.

- `workspace_open` returns `INVALID_INPUT`. Use `workspace_list`; each entry adds
  `name`, `root`, and `rootAvailable`.
- IDs (`ws_local_...`) survive restarts unless a folder is renamed/moved; re-list on `NOT_FOUND`.
- With multiple folders, omitting `workspaceId` returns `CONFLICT`. Stdio supports `workspace_set_active`; local HTTP does not, so pass the ID every time.
- Retryable `UNAVAILABLE` and `rootAvailable: false` mean a folder vanished or was replaced (e.g. a dropped mount). Status and close still work; retry other tools after restoration.
- `workspace_close` stops processes, never deletes local files; `workspace_recover` reopens the same ID.

## Result envelope

Standard MCP text content contains human-readable output and continuation markers; `structuredContent` carries the machine envelope:

| Field | Meaning |
| --- | --- |
| `ok` | `true` only when the operation succeeded |
| `message` | Bounded human summary |
| `data` | Operation-specific JSON payload when available |
| `error.code` | Stable failure category |
| `error.message` | Bounded failure detail |
| `error.retryable` | Whether retry may be appropriate after checking state |
| `truncated` | Output was cut at a configured or operation bound |
| `cursor` | Continuation handle only for the operation that returned it |

Messages are at most 2,000 characters and cursors 256. If a truncated result has no cursor, narrow the request.

Errors may include `resumeAction` (e.g. `reconcile_push`) and compare-and-set operands `currentHeadOid`/`expectedHeadOid` or `currentRemoteOid`/`expectedRemoteOid`.

## Error codes

| Code | Response |
| --- | --- |
| `AUTHENTICATION_FAILED` | Stop; correct or rotate client credentials outside the workspace. |
| `FORBIDDEN` | Stop; target or action is outside owner policy. |
| `INVALID_INPUT` | Correct fields, bounds, paths, or invalid state transition. |
| `NOT_FOUND` | Re-list or re-read; do not guess an ID/name/path. |
| `CONFLICT` | Re-read current state and rebuild the intended mutation. |
| `EXPIRED` | The workspace/resource is gone; open a new workspace if authorized. |
| `LIMIT_EXCEEDED` | The owner's counted-workspace quota is full, or another capacity bound was hit. Counted statuses are `CREATING`, `ACTIVE`, and `NETWORK_QUARANTINED`; a record in `REAPING` is in flight to teardown and holds no slot. List workspaces, close one, or retry when explicitly retryable. |
| `TIMEOUT` | Inspect current state before rerunning; work may have partially changed state. |
| `CANCELLED` | Inspect current files/Git/process state before deciding next action. |
| `UNAVAILABLE` | Retry only when marked retryable and after checking external prerequisites. |
| `INTERNAL_ERROR` | Preserve bounded evidence and stop repeated retries. |
| `UNKNOWN_REMOTE_STATE` | A push or finalize was interrupted before its remote outcome was confirmed. Do not start a new mutation; follow `error.resumeAction` and retry the identical request with the same idempotency key so the service reconciles against the destination ref. |
| `STALE_HEAD` | `git_commit` `expectedHeadOid` no longer matches HEAD; inspect the returned `currentHeadOid`/`expectedHeadOid`, rebuild on the new base, then retry. A diverged remote ref on `git_push` force-with-lease returns `CONFLICT` with current/expected remote OIDs instead. |
| `RUNNER_RESTARTED` | An in-flight task was interrupted by a runner restart and its record is terminal. Re-list/read task state; start fresh work rather than resuming the old process. |
| `AUTHORIZATION_REQUIRED` | `/mcp-gateway` only: the downstream OAuth server has no usable grant. Not retryable from a tool; ask the owner to Connect or Reauthorize that server in the dashboard, then retry. |
| `GITHUB_USER_AUTHORIZATION_REQUIRED` | The person's connected GitHub user authorization was revoked (GitHub refused to renew it). Not retryable, and no secret or App token is tried instead. Stop and ask the person to reconnect it, or disconnect it, in Dashboard → Integrations → GitHub → GitHub user. |

## Idempotency keys

Use a fresh semantic key for each new resource or intended mutation. A key of
8–128 characters using ASCII letters, digits, `.`, `_`, `:`, and `-` is the
recommended safe subset; creation ops and `workspace_finalize` enforce it, while
`git_commit` and `git_push` accept a broader 1–256-character string.

Reuse the same key only to recover the identical operation with identical
parameters after a lost response or an `UNKNOWN_REMOTE_STATE`:

- Creation ops (`workspace_open`, `shell_open`, `sessions_open`, `tasks_run`)
  return the previously created resource; reuse never creates a replacement.
- Git mutations (`git_commit`, `git_push`, `workspace_finalize`) take the key
  before the first attempt and reuse it to reconcile an unverified outcome. A
  same-key replay reporting `alreadyFinalized: true` is confirmed success; do
  not issue another mutation.

Changing the operation or its parameters requires a new key; a mismatched reuse
returns `CONFLICT`. For `workspace_open`, omitting `networkProfile` and passing
`network-none` explicitly are different parameters, so a `network-none` retry
after a failed default-profile open needs its own key.

## Workspace operations

<!-- cloudharness-tool:workspace_open -->
### `workspace_open`

Clone an approved repository and start its bounded executor.

- Required: `repositoryUrl` (credential-free HTTPS URL). Pass an `idempotencyKey` you can reuse on a retry; omitted, a retry opens a second workspace.
  To open several repositories in one workspace, pass `repositories` instead;
  see [multi-repository workspaces](multi-repository-workspaces.md).
- Optional: `ref` (1–255 characters, cannot start with `-`), `fetchDepth`
  (0–100000; 0 clones full history), `shallowSince` (ISO date/datetime) —
  mutually exclusive, and omitting both keeps the default single-commit
  shallow clone. Use these when the agent needs `git_log` history right after
  opening; otherwise prefer `github_read`'s `commit_list`/`compare` actions,
  which read GitHub history without changing clone cost. `networkProfile`
  (`dependency-access` or `network-none`). Omit `networkProfile` to use the
  instance default, which already grants GitHub-capable egress (public DNS and
  TCP 80/443 through an attested host firewall). Pass
  `networkProfile: "network-none"` only when the owner asks for isolation; it
  blocks all executor egress. The legacy `networkMode` field is rejected.
- Optional `ttlSeconds` (60–86,400) and `idleTtlSeconds` (60–43,200) are clamped to `workspace_capabilities` `workspaceLifetime.maxWorkspaceLifetimeSeconds` and the granted lifetime; omit them for the defaults. Check `lifetime.capped` (`requestedSeconds`/`grantedSeconds`) before work that must end by `hardExpiresAt`.
- Returns workspace metadata including opaque `workspaceId`, status, network profile, timestamps, expiry, and the `lifetime` block. A fresh open usually also returns a
  content-free `repositoryContext` summary (digest, discovered guidance paths,
  client targets, sizes, truncation, warnings). It is best-effort: its absence
  is not an error and does not mean the repository has no guidance.
- `toolkits` accepts `{ kind: 'preset' | 'git' | 'agentkit' }` selections.
  Licensed AgentKit kits (`kind: 'agentkit'`, e.g. `kitId: 'engineer'`) stay
  `owner`-scoped, need an operator-pinned registry signing key plus a stored
  licence token, and report `verification: 'registry-signed'` with a
  `warnings` entry when a pre-release channel was mounted.
  `skillSets` projects library skills: [Skill sets](skill-sets.md).
- `kitLocks` (at most two, needs `ENABLE_KIT_LOCK_INSTALL`) pins the kits of an
  `agentkit.skill-lock/v1` lock as `kit-lock-<kitId>`: unusable locks return
  `INVALID_INPUT`, missing locked skills `NOT_FOUND`; personal locks are refused.
- Side effects: clone, state record, workspace directory, executor creation;
  may contact the approved repository host through the trusted clone broker.
- Recovery: after a lost response, retry with the same key. A different key is
  a new open request and may hit the active-workspace limit.

<!-- cloudharness-example:workspace_open
{"repositoryUrl":"https://github.com/example/project.git","ref":"main","idempotencyKey":"open-project-20260817"}
-->

<!-- cloudharness-tool:workspace_list -->
### `workspace_list`

List owner-visible workspace records, including inactive records.

- Optional: `cursor`; `limit` defaults to 100 and permits 1–500.
- Returns `data.workspaces`; a next cursor is returned when another page exists.
- Read-only and safe to repeat.

<!-- cloudharness-tool:workspace_status -->
### `workspace_status`

Read one workspace record by opaque ID.

- Required: `workspaceId`.
- Returns current lifecycle state and metadata. It can inspect a closed or failed
  record, unlike tools that require an active executor.
- Read-only and safe to repeat.

<!-- cloudharness-tool:workspace_capabilities -->
### `workspace_capabilities`

Inspect workspace and bound repository authorization capabilities without modifying state or minting tokens.

When `repositoryAccessReason` is present, the GitHub App installation cannot read the repository (for example it lacks the Contents permission), so `read` and `push` are false; an owner must approve the App's Contents permission.

- Optional: `workspaceId`.
- Returns high-level capabilities (`repository`, `workspace`), fine-grained permissions (`contents`, `issues`, `pullRequests`), and direct operation authorizations (`gitPush`, `issueCreate`, `pullRequestCreate`, `pullRequestDiff`, `commitList`, `compare`, `fileRead`, `treeList`, `repositoryInfo`, `codeSearch`, `batchRead`, `releaseList`, `tagList`, etc.). `workspace.defaultNetworkProfile` reports the effective profile applied when `workspace_open` omits `networkProfile`, and the `repository` issue/pull-request flags reflect the permissions the verified installation actually grants. `githubActions.readOnly` lists actions served by the read-only-annotated `github_read`, which clients may group or pre-allow; `githubActions.gated` lists actions that stay on the destructive-annotated `github_action`; `githubActions.repositoryReference: true` means `github_read` also accepts `repository` to read without a workspace. `workspaceLifetime` (`defaultLifetimeSeconds`, `maxWorkspaceLifetimeSeconds`, `minLifetimeSeconds`, `defaultIdleTtlSeconds`) reports what the next `workspace_open` can be granted; it is also returned without a `workspaceId` when no workspace is active.
- Read-only and safe to repeat.

<!-- cloudharness-example:workspace_capabilities
{"workspaceId":"ws_aaaaaaaaaaaaaaaaaaaa"}
-->

<!-- cloudharness-tool:workspace_close -->
### `workspace_close`

Terminate the executor and remove the workspace directory.

- Required: `workspaceId`.
- Returns the final closed record. Closing an already closed workspace succeeds.
- Destructive and irreversible for uncommitted changes and unpushed commits.
  Review Git status, close managed processes, and preserve authorized results
  before calling.

<!-- cloudharness-example:workspace_close
{"workspaceId":"ws_aaaaaaaaaaaaaaaaaaaa"}
-->

<!-- cloudharness-tool:workspace_lease_renew -->
### `workspace_lease_renew`

Explicitly renew the active workspace idle lease or reactivate a recoverable expired workspace.

- Optional: `workspaceId`, `extensionSeconds` (60–86,400).
- Returns refreshed lease metadata with remaining lease time.
- Never extends past `hardExpiresAt`. A renewal the deadline caps still returns
  `ok: true` but sets `leaseCapped: true`, `requestedExpiresAt`, and a
  `leaseWarnings` entry; check `leaseCapped` before a long step and plan to
  push, finalize, or open a fresh workspace before `hardExpiresAt`.
- Live agents, tasks, terminals and recently used shells or sessions refresh
  the idle lease up to `hardExpiresAt`; see [checkpoints](artifacts.md#emergency-checkpoints).

<!-- cloudharness-example:workspace_lease_renew
{"workspaceId":"ws_aaaaaaaaaaaaaaaaaaaa","extensionSeconds":3600}
-->

<!-- cloudharness-tool:workspace_recover -->
### `workspace_recover`

Recover an active or recoverable expired workspace to active state, or inspect, patch, or export unpushed work.

- Optional: `workspaceId`, `mode` (`resume` (default), `status`, `patch`, or `export`), `targetBranch`.
- Returns restored active workspace, recovery status, unpushed patch, or branch recovery details. Side effects: `status` and `patch` only read. `export` publishes: it commits every uncommitted change and pushes `HEAD` to `targetBranch` (default: the current branch). Use `patch` when nothing may be committed or pushed.

<!-- cloudharness-example:workspace_recover
{"workspaceId":"ws_aaaaaaaaaaaaaaaaaaaa","mode":"resume"}
-->

<!-- cloudharness-tool:workspace_context -->
### `workspace_context`

Read compact active workspace overview, branch, remaining lease, and Git identity.

- Optional: `workspaceId`, `clientProfile`, `include`, `contentMode`
  (`none` or `excerpt`), `cursor`, `limit`, `maxBytes`.
- Returns active workspace ID, repository URL, current branch, remaining lease
  time, default Git author, and a bounded `manifest` of repository guidance,
  languages, test commands, and skills with untrusted repository provenance.
- Instruction items carry `activeForClient` for the requested `clientProfile`
  and, when inactive, an `inactiveReason` such as `overridden-by:AGENTS.override.md`,
  `duplicate-of:<path>`, or `unreadable`. This is the same decision `agent_spawn`
  uses to bootstrap a managed agent.
- If you are not a managed agent, pass your own `clientProfile`, then
  `files_read` the active paths you need in full; excerpts are bounded.

<!-- cloudharness-example:workspace_context
{"workspaceId":"ws_aaaaaaaaaaaaaaaaaaaa"}
-->

<!-- cloudharness-tool:workspace_set_active -->
### `workspace_set_active`

Set the preferred active workspace for subsequent calls that omit `workspaceId`.

- Required: `workspaceId`.
- Returns confirmation and updated active workspace context.

<!-- cloudharness-example:workspace_set_active
{"workspaceId":"ws_aaaaaaaaaaaaaaaaaaaa"}
-->

<!-- cloudharness-tool:workspace_repos_list -->
### `workspace_repos_list`

List the workspace's checkouts: `repositoryId`, `alias`, `repositoryUrl`, `ref`,
`access`, `primary`, and `path` (`repos/<alias>`, or `.` for a single-repository
workspace). Optional: `workspaceId`. Read-only; call it before passing `repositoryId`.

<!-- cloudharness-tool:workspace_repo_status -->
### `workspace_repo_status`

Per checkout: `branch` (tracking line), `hasUncommitted`, and short `status`, or
`error` when it cannot be read. Optional: `workspaceId`, `repositoryId`. Read-only.

<!-- cloudharness-tool:secrets_list -->
### `secrets_list`

List available global and environment secret names and descriptions without revealing secret values. Reference credentials by name in commands.

- Optional: `workspaceId`, `environmentId`, `query` (case-insensitive substring filter for names and descriptions), `cursor`, `limit` (default 100, max 500).
- Returns value-free metadata records: `{ name, description, scope: 'global' | 'environment', environmentId, version, updatedAt }[]`.
- Global secrets (inherited by all workspaces) and environment secrets are both returned. Environment secrets override global secrets on name collision.
- `GH_TOKEN` and `GITHUB_TOKEN` are accepted secret names. A global runtime secret with one of those names authenticates the workspace's bundled `gh` CLI and also serves as the runner's fallback GitHub credential for `github_action` and private Git operations. Every other control-plane, GitHub App, and toolchain name (including every `GITHUB_APP_` name) is reserved and rejected.
- A GitHub credential stored this way is injected into the executor environment, so any process in the workspace can read it. Never create one to work around a missing scope; prefer the narrowest fine-grained token.
- Secret values are strictly write-only and never exposed via MCP tools.
- In local stdio mode, returns a structured error explaining that retained environment secrets require remote runner storage.

<!-- cloudharness-example:secrets_list
{"workspaceId":"ws_aaaaaaaaaaaaaaaaaaaa","query":"database"}
-->

<!-- cloudharness-tool:agent_result -->
### `agent_result`

Read the runner verdict on one coding agent (spawned as in [subagents](subagents.md)).

- Required: exactly one of `agentId` or `idempotencyKey`. Optional: `workspaceId`. `NOT_SUPPORTED` unless the owner enabled `AGENT_AUTONOMY_ENABLED`; then use `agent_status`.
- `ready: false` while running (`nextAction: "WAIT"`). A success is `UNVERIFIED`: check the Definition of Done yourself. `VERIFIED` comes only from a passing, current `agent_verify` on a mission root (see [subagents](subagents.md)). On a mission root, `mission` is the shared pool, `verification` holds the latest verification, and `nextAction` may be `VERIFY` or `REMEDIATE`. `UNKNOWN_EFFECTS` means a mutation's outcome is unknown: inspect the workspace before any retry. `PARTIAL` changed the workspace; `FAILED` did not (reads never count, see `evidence.reads`). A compacted agent has `outcome: null`, `lineageSpend: null`, and `terminalReasonCode: null`: its evidence is gone. When `AGENT_MISSIONS_ENABLED` is on, `latestCheckpoint` summarizes the latest verified dirty-work checkpoint. Branch on `terminalReasonCode` and `lineageSpend`, and follow `nextAction` (`RAISE_BUDGET`, `CONTINUE` with `continueFrom`, `INSPECT_LOGS`, `RECONCILE_EFFECTS`, `VERIFY`, `REMEDIATE`, `NONE`).

<!-- cloudharness-example:agent_result
{"agentId":"agent_aaaaaaaaaaaaaaaaaaaa"}
-->

## Lifecycle details

- Active workspace calls refresh idle expiry but cannot extend beyond the
  configured absolute lifetime.
- Workspace metadata is durable; executor files exist only until close/expiry.
- Task records and their bounded output are durable: they remain queryable via
  `tasks_list`/`tasks_status` across a runner restart. An interrupted task
  process is not resumed and becomes terminal with `RUNNER_RESTARTED`; its
  output may be retained as an artifact during workspace cleanup.
- Shell and session handles and buffered output live in runner memory only.
  After a runner restart those interactive processes and handles are gone.
- If a workspace is `EXPIRED`, never reuse its handle. Open a new authorized
  workspace and reconstruct state from durable repository history.

## Interrupted mutation checklist

1. Read the structured error and `retryable` flag.
2. Recheck workspace status.
3. Inspect the affected file, Git state, task list, or external result.
4. Retry only when the desired effect is absent and the operation is safe.
5. For a lost creation response, reuse its original idempotency key; for an
   unverified `git_push`/`workspace_finalize` outcome, retry the identical
   request with the same key so the service reconciles instead of re-pushing.
6. Report any outcome that remains unverifiable.
