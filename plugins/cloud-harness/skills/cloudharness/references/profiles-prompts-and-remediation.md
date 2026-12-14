# Tool profiles, prompts, context resources, and remediation

These surfaces change what a client sees or how it recovers, never what a
session may do. Every call is still an ordinary tool call with the session's
own authorization.

## Tool profiles and `tools_discover`

The endpoint accepts `?profile=core` or `?profile=full`:

- `full` (the default, also when the parameter is absent) lists every tool.
- `core` lists a short set (`workspace_open`, `workspace_context`,
  `files_read`, `grep_search`, `files_apply_patch`, `files_write_batch`,
  `bash`, `workspace_finalize`, `operation_wait`, `agent_spawn`,
  `agent_status`, `agent_result`, `agent_message`) plus `tools_discover`.

Under `core`, a tool missing from your list is not missing from the server.
Call `tools_discover` to find it, then call it by name:

- `query`: words that must all appear in the tool name, title, or description.
- `domain`: the tool-name prefix before the first underscore, such as `git`,
  `github`, `memories`, or `skills`.
- `limit` (1 to 50, default 25) and `cursor` page the result; `total` and
  `domains` describe everything that matches.

Each entry has `name`, `title`, `domain`, and a one-line `summary`. Discovery
omits only automation tools your scopes or the instance switch rule out; a
tool behind a runner feature switch is listed and answers `FEATURE_DISABLED`
when called. A tool you are not granted is refused at call time exactly as under
`full`. `tools_discover` exists only on `core` sessions.

## Prompts

Clients that show MCP prompts on the remote endpoints offer four workflow
starters; local stdio and local HTTP servers offer none. Arguments are strings
and are validated strictly:

| Prompt | Arguments |
| --- | --- |
| `fix-issue` | `repositoryUrl`, `issue` (`123` or `#123`), optional `ref` |
| `review-pr` | `repositoryUrl`, `pullRequest`, optional `focus` |
| `ship-feature` | `repositoryUrl`, `feature`, optional `ref` |
| `multi-repo-change` | `repositories` (2 to 10 HTTPS URLs, comma or space separated), `change` |

A prompt returns instructions only. Follow them with normal tool calls, and
still apply this skill's safety rules: a prompt never authorizes a push,
merge, or pull request the user did not ask for.

## Workspace context resources

On the remote endpoints, clients that read MCP resources can attach
read-only, bounded JSON for a workspace you own:

| URI | Content |
| --- | --- |
| `cloudharness://workspaces/<workspaceId>/summary` | State, repository, ref, network profile, lease, checkouts |
| `cloudharness://workspaces/<workspaceId>/git-status` | Branch, change counts, up to 200 changed paths, diff sizes (primary repository) |
| `cloudharness://workspaces/<workspaceId>/agents` | Up to 25 agents with status and `terminalReasonCode` |

A foreign or unknown workspace, and an unauthenticated session, read as
`Resource not found`. The resources are a snapshot: use `git_status`,
`git_diff`, `workspace_repo_status`, or `agent_status` for full detail or a
specific repository. Local stdio mode serves no resources.

## Error remediation

A failed result may carry `error.remediation`:

| Field | Meaning |
| --- | --- |
| `kind` | `owner_approval`, `refresh_and_retry`, `reduce_request`, `authorize`, `configure`, `wait_for_operation`, or `wait_for_approval` |
| `summary` | Fixed guidance for that error; it never repeats the error message |
| `suggestedCall` | A tool, with arguments where known, to run next |
| `waitOperationId` | The operation to wait on again instead of starting a new one |
| `waitApprovalId` | The owner approval to wait on again instead of retrying the action |
| `dashboardUrl` | A Dashboard path for the person, such as `/dashboard/approvals`, relative to the harness origin (never the API-key edge; API-key sessions get none) |

Act on it in this order:

1. `owner_approval` and `authorize`: stop and tell the person what to approve
   or connect, and where. No tool can approve on the owner's behalf.
2. `refresh_and_retry`: run the suggested read, review what changed, then
   retry with current values. Reuse an `idempotencyKey` only for the same
   request.
3. `wait_for_operation`: call `operation_wait` on `waitOperationId` (or the
   suggested `agentId`). `wait_for_approval`: tell the person to decide on the
   Dashboard, then call `operation_wait` on `waitApprovalId`; never retry or
   try to approve it.
4. `reduce_request` and `configure`: narrow the request or pass the missing
   input (for example `profileId`); otherwise ask the owner.

`retryable` still decides whether an unchanged retry can succeed.

## Runner failures and batches

A failed call is a result with `isError: true`; read
`structuredContent.error.code` and `retryable`, never treat it as an argument
error. When the API gets no usable answer from the runner:

- `UNAVAILABLE` (retryable, with `retryAfterMs`): the connection was refused
  (not delivered), closed before or during the answer (a mutation may have
  been applied: re-read state before retrying it), or an HTTP error came back
  without a runner answer.
- `TIMEOUT` (retryable): the API's request deadline passed.
- `INTERNAL_ERROR` (not retryable): the runner's answer does not match the API
  contract, or the runner refused the API's credential; an operator must fix
  the deployment.

Run parallel reads in small batches and collect them with
`Promise.allSettled`, so one failure keeps the other results; retry only the
failed calls after `retryAfterMs`.

## Optional idempotency keys on interactive creates

`workspace_open`, `shell_open`, `sessions_open`, and `tasks_run` accept an
omitted `idempotencyKey`: the server generates one, so a retry without a key
creates a second workspace, shell, session, or task. Pass your own key
whenever you may retry after a lost response, and reuse it for that retry.
`agent_spawn` and `agent_message` always require a key, because they spend
model budget. Multi-step, external, and owner configuration operations, such
as `workspace_repos_finalize`, `github_repository_create`,
`workspace_repo_add`, `workspace_repo_remove`, `model_profile_create`, and
`model_profile_update`, require one too.

## Default model profile

`agent_spawn` may omit `profileId` when the owner set a default model profile
on the Dashboard Models page; `model_profile_list` shows it as
`defaultProfileId`. Without a usable default the spawn fails closed with
`INVALID_INPUT` and a `configure` remediation pointing at `/dashboard/models`:
pass `profileId` or ask the owner to set a default. No tool sets the default.
