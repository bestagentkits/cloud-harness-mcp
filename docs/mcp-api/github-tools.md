# GitHub tool semantics

Part of the [MCP usage and tool semantics](../mcp-api.md).

## Semantics that are easy to misread

- `github_read` is a read-only, non-destructive tool sharing the same broker
  and handler as `github_action`, restricted to the read actions (`pr_list`,
  `pr_view`, `pr_diff`, `pr_review_threads`, `pr_reviews`, `issue_list`, `issue_view`,
  `commit_list`, `compare`, `file_read`, `tree_list`, `repository_info`, `code_search`, `batch_read`,
  `release_list`, `tag_list`, `ref_get`, `commit_status_get`, `check_runs_list`, `workflow_runs_list`, and
  `workflow_run_view`). It exists because MCP client approval prompts key off tool-level
  annotations: `github_action` is annotated destructive as a whole (there is no
  per-action server approval gate), so every action on it — including reads —
  could trigger an approval prompt. `github_read` carries the read-only annotation,
  which clients may use to group it or let the user pre-allow it; whether and how
  often a client prompts is the client's decision, not a server guarantee. Prefer
  `github_read` for any read; `github_action` still accepts the older read actions
  for backward compatibility, but `pr_diff`, `file_read`, `tree_list`,
  `repository_info`, `code_search`, and `batch_read` exist only on `github_read`. `commit_list` supports `limit`, `sha`, `path`, `since`, and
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
- `tree_list` walks a directory recursively at one commit without a checkout.
  It takes an optional `path` (the whole tree when omitted), `sha` (default
  `HEAD`, the default branch), and `maxEntries` (default 1,000, at most 10,000).
  The helper resolves the directory at the commit as `file_read` does and reads
  GitHub's recursive tree through the same 8 MiB download cap. Each entry has a
  repository-relative `path`, `type` (`file`, `dir`, `symlink`, or `submodule`),
  `sha`, and `size`. The response carries `commitSha`, `treeSha`,
  `entriesListed`, `entriesReturned`, and `truncated`, with `truncation`
  stating each cut: `upstream` (GitHub stopped the recursive listing),
  `entryLimit` (more than `maxEntries` entries), and `byteLimit` (the next entry
  did not fit `maxOutputBytes`). `truncated: false` means every entry under the
  directory is in the response; otherwise narrow `path`. A path absent at the
  commit returns `exists: false`, a path that is not a directory fails with
  `INVALID_INPUT`, and a tree over the download cap returns `LIMIT_EXCEEDED`.
  There is no cursor.
- `repository_info` returns the repository's numeric `id`, `fullName`,
  `defaultBranch`, `visibility`, `private`, `archived`, `disabled`, `fork`,
  `isTemplate`, `language`, `sizeKb`, `pushedAt`, and `url`, plus `revision` and
  its `headSha`: the commit of the optional `sha`, or of the default branch when
  it is omitted, and `null` for an empty repository. Both actions mint a
  `contents: read` token and exist only on `github_read`.
- `code_search` searches file contents with GitHub's code search API, scoped to
  the bound or named repository, without a checkout. It takes `query` (at most
  200 characters), `limit` (results per call, default 20, at most 100), and
  `cursor`. The query may be narrowed only by `path:`, `language:`,
  `extension:`, and `filename:` (optionally negated with `-`) and must keep
  a search term; any other qualifier (`repo:`, `org:`, `user:`, `in:`, ...),
  `AND`/`OR`/`NOT`, a parenthesis outside double quotes, an unbalanced quote,
  a backslash, or a control character fails with `INVALID_INPUT`, and the helper checks
  the same rules before it calls GitHub. The helper, not the caller, puts
  `repo:<owner>/<name>` first in the query, and a result from any other repository fails the read
  (on a repository-context read, so does a result whose numeric repository id
  differs from the resolved one). Each result has `path`, `name`, the
  matched blob `sha`, `url`, and up to three text-match `fragments` of at
  most 1,000 characters (`fragmentsTruncated` says when any was cut). The
  response carries `searchedRef: "default_branch"`, `totalCount`,
  `startIndex`, `resultsReturned`, `nextCursor`, and `truncated` with
  `truncation`: `incompleteResults` (GitHub's search timed out before
  finding every match) and `resultLimit` (more than the 1,000 results GitHub
  returns for one query) mean some matches can never be returned, so
  `truncated: true` asks for a narrower query; `byteLimit` only means this
  response stopped at `maxOutputBytes` and `nextCursor` continues from the
  first result left out. The cursor is bound to the principal (or workspace),
  the exact query, and `limit`, and on a repository-context read to the
  numeric repository id, like the other cursors.
  - GitHub's code search indexes only the default branch, and not every file
    (large files and some repositories, such as forks and archives, may not be
    indexed), so results are not pinned to a commit and no match is not proof
    that the text is absent. Read a hit with `file_read` at a pinned commit
    (`repository_info` gives the default branch's `headSha`) before citing it.
  - GitHub allows only a few code searches per minute per token, separately from
    the general API limit. A code search rate limit returns the same retryable
    `GITHUB_RATE_LIMITED` with `retryAfterMs` as every other read.
    It mints a `contents: read` token. An executor image without
    `code_search` returns a retryable `UNAVAILABLE` until the image is updated.
- `batch_read` runs up to 20 `file_read` and `tree_list` reads of one
  repository in one call and one short-lived helper container. It takes
  `items` (each `{ "action": "file_read", "path" }` or
  `{ "action": "tree_list", "path"?, "maxEntries"? }`) and an optional `sha`
  for the whole batch; an item takes no `sha` or `cursor`. `code_search` and
  `pr_diff` are not batchable: code search is not pinned to a commit, and a
  diff needs another permission and its own cursor. The helper first resolves
  `sha` (or the default branch) to one commit, as `repository_info` does, and
  every item then reads that commit, so the items agree with each other. The
  response carries `revision` (the requested `sha`, or `null`), `commitSha`,
  `repository` (the `repository_info` fields), and `items` in request order,
  each `{ index, action, path, ok: true, result }` or
  `{ index, action, path, ok: false, error: { code, message, retryable } }`.
  - **Bounds.** Each item's `result` is the single action's response, cut to
    what is left of `maxOutputBytes` divided by the items still to shape (at least
    an equal share; a small item leaves the rest to later ones), so a large file reports `contentStatus:
    "text"` with a `nextCursor` that `file_read` continues at `sha: commitSha`,
    and a long tree reports `truncation.byteLimit`. Items share one 8 MiB
    download cap (each file is still at most 4 MiB), counted in bytes
    downloaded from GitHub, the lookups, trees, and responses of failed items
    included: an item whose download would pass what is left fails with
    `LIMIT_EXCEEDED`, and once the cap is reached no further item starts and
    the rest fail with `LIMIT_EXCEEDED` without being read.
  - **Deadline.** One deadline runs from the helper's start, inside the
    runner's 60-second helper timeout: no item starts after 40 seconds (the
    rest fail with `LIMIT_EXCEEDED`, "ran out of time"), an item still running
    at 50 seconds is stopped (`LIMIT_EXCEEDED`, "was stopped"), and the
    identity re-check must finish by 57 seconds. When the revision lookup or
    the re-check has no time left, the whole call fails with a retryable
    `UNAVAILABLE` instead of returning output whose repository was not
    verified again. Read items that ran out of time on their own.
  - **Failures.** One item's failure (a GitHub error, a rate limit as
    `GITHUB_RATE_LIMITED`, a path that is not a directory as `INVALID_INPUT`,
    or content holding the read's credential as `FORBIDDEN`) is that item's
    `error`; an absent path is `exists: false`, as for the single action. The
    whole call fails only when the revision cannot be resolved, the credential
    is refused, the repository identity check fails (`CONFLICT`
    `REPOSITORY_MOVED:` or `REPOSITORY_ID_CHANGED:`, see below), or an item
    reports a commit other than `commitSha`, which fails closed as a retryable
    `UNAVAILABLE`.
  - It mints one `contents: read` token for the whole batch, and
    `workspace_capabilities` reports it as `operations.batchRead`. An executor
    image without `batch_read` returns a retryable `UNAVAILABLE` until the image
    is updated. A coding agent may batch its own workspace repository through
    its proxied `github_read`, never a `repository` reference.
  - **Cost compared with single reads.** N single repository-context reads run
    N helper containers, mint N tokens, and make 2N identity calls (one before
    and one after each action); a batch of N items runs one container, mints
    one token, and makes 4 fixed GitHub calls (the identity read before and after,
    and the repository and commit reads that pin the revision) plus the items' own. The runner
    tests (`apps/runner/test/github-repository-context-reads.test.ts`) assert
    the one container and one mint with a fake helper. No wall-clock latency
    was measured: the fake helper has no container start or network cost, so
    any figure from it would mean nothing. The saving is per container start
    plus per identity round trip, and should be measured on a real host before
    any latency figure is quoted, with the procedure in
    [operations](../operations.md#measuring-repository-context-read-latency).
- **Repository-context reads.** `github_read` also takes `repository`
  (`owner/name` or `https://github.com/owner/name[.git]`) in place of
  `workspaceId` and `repositoryId`; combining them fails validation. Every read
  action is served this way with no workspace record, clone, lease, or executor:
  only the same short-lived credential helper container runs. Use it to inspect a
  repository before deciding to open a workspace, or to keep reading after the
  workspace that held the repository expired or was quarantined.
  - The reference must name a github.com repository and passes the same host and
    address policy as `workspace_open`. The runner never falls back to the
    caller's active workspace to pick a repository.
  - Authorization is the workspace-bound read's, decided again on every call:
    the principal's own GitHub App grant, then its connected GitHub user lane,
    then its own fallback secret. A repository the principal has no grant for, or
    whose grant was revoked, fails with `REPOSITORY_OPERATION_NOT_AUTHORIZED` (or
    the user lane's own refusal). No credential is returned.
  - Every returned result, a success or a GitHub failure such as a rate limit,
    carries `data.repositoryContext` (`provider: "github"`, `fullName`,
    `repositoryUrl`, and `githubRepositoryId` once GitHub resolved the name); a
    refusal raised before or after GitHub answers (authorization,
    `INVALID_INPUT`, `STALE_HEAD`, `CONFLICT`) does not.
  - The helper resolves the name to GitHub's immutable numeric repository id
    before the action runs, in the same container and with the same credential.
    GitHub answers a renamed or transferred repository's old name with a
    redirect to the new one; the harness does not follow it. When the name now
    resolves to another full name, the read fails with `CONFLICT`: its message
    starts with `REPOSITORY_MOVED:` and names the current full name and id, and
    `error.repository` carries that full name; read it again by that name. A helper image without this preflight fails closed with a
    retryable `UNAVAILABLE`. Cite `githubRepositoryId` rather than the name when
    a reference must survive a rename.
  - Commit pinning is the action's own: `file_read` reports the resolved
    `commitSha` and its cursor is bound to the blob, and `pr_diff` pages are
    bound to the base and head SHAs, so a moved ref returns `STALE_HEAD` instead
    of mixing revisions. Cursors are bound to the principal and carry the
    numeric repository id: a cursor continues under the repository's new name
    after a rename, a cursor whose id differs from the one the name resolves to
    now (a name re-registered after a transfer) fails with `CONFLICT` whose
    message starts with `REPOSITORY_ID_CHANGED:`, and a cursor from another principal or from a
    workspace is refused with `INVALID_INPUT`.
  - GitHub failures keep their typed codes (`GITHUB_RATE_LIMITED` with
    `retryable` and `retryAfterMs`, `NOT_FOUND`, `LIMIT_EXCEEDED`); an App mint
    failure is raised rather than retried with another credential.
  - Coding agents cannot use it: an agent's `github_read` stays confined to its
    workspace repository (`FORBIDDEN`). `github_action` does not accept it.
    For a workspace, `workspace_capabilities.githubActions.repositoryReference`
    is `true` where the runner supports it; local mode returns `NOT_SUPPORTED`.
  - **Promoting a read into a workspace.** When reading is not enough, call
    `workspace_open` with `promoteFrom: { repository, githubRepositoryId,
    commitSha }` instead of `repositoryUrl`: the reference you read, the
    `repositoryContext.githubRepositoryId` it reported, and the full commit SHA
    you read (`repository_info` `headSha`, or a read's `commitSha`). It cannot
    be combined with `repositoryUrl`, `repositories`, or `projectId`; `ref`
    optionally names the branch to keep checked out. Before any workspace
    record, clone, or executor exists, the runner runs one brokered
    `repository_info` read at that commit, with the same grant re-check and
    identity preflight as every repository-context read: a renamed or
    transferred name fails with `CONFLICT` `REPOSITORY_MOVED:`, a name that now
    resolves to another numeric id fails with `CONFLICT`
    `REPOSITORY_ID_CHANGED:`, a repository without a grant fails with
    `REPOSITORY_OPERATION_NOT_AUTHORIZED`, and an unknown commit fails with
    `NOT_FOUND`. The clone helper then moves the cloned branch to that commit
    (fetching it when the branch has moved on since the read). The
    remote-tracking branch keeps the remote's real tip, so when the branch has
    moved on, `git_status` reports the checkout as behind it (or, in a shallow
    clone that cannot prove ancestry, diverged). The runner
    checks the checkout's `HEAD` before the executor starts. A checkout at any
    other commit, which is what an executor image older than the pin produces,
    fails the open with a retryable `UNAVAILABLE` and removes it. A promoted
    workspace receives no secrets, global secrets included, unless the request
    sets `confirmEnvironmentInjection: true` (with `environmentId` for an
    environment, or alone for the global secrets). The result carries
    `promotedFrom` (`provider`, `fullName`, `repositoryUrl`,
    `githubRepositoryId`, `commitSha`, `secretInjectionConfirmed`); an
    idempotent replay returns the workspace without it. The promotion joins
    the idempotency fingerprint, so a key reused with another commit is a
    `CONFLICT`. Local mode refuses `workspace_open` altogether.
- `github_action` executes authenticated GitHub CLI actions (`pr_list`, `pr_view`,
  `pr_create`, `pr_update`, `pr_comment`, `pr_review`, `pr_review_comment`, `pr_review_reply`,
  `pr_review_thread_resolve`, `pr_review_thread_unresolve`, `pr_reviewers_request`,
  `pr_reviewers_remove`, `pr_ready`, `pr_convert_to_draft`, `pr_merge`, `pr_auto_merge_enable`,
  `pr_auto_merge_disable`, `issue_list`, `issue_view`, `issue_create`, `issue_comment`,
  `issue_comment_update`, `label_create`, `issue_labels_add`, `issue_labels_remove`,
  `issue_update`, `issue_publish`, `commit_list`, `compare`, `release_list`, `tag_list`,
  `commit_status_create`, `check_run_create`, `check_run_update`, `workflow_dispatch`,
  `workflow_run_rerun_failed`, and the `github_read` actions) through an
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
  and https `targetUrl`) on a full commit SHA; `check_run_create` creates a check run on a
  full commit SHA (`name`, `status`, a `conclusion` only with `status: completed`, and
  `title` with `summary` set together; it accepts an `idempotencyKey`) and
  `check_run_update` moves an existing `checkRunId` forward, both needing the App's
  `checks` write permission; `commit_status_get` returns the combined
  status and `check_runs_list` the latest check runs for a SHA, each with the
  `externalId` it was created with (`null` when it has none); `pr_reviews` returns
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
  [`apps/runner/src/workspace-service.ts`](../../apps/runner/src/workspace-service.ts)
  and
  [`apps/runner/src/github-app-broker.ts`](../../apps/runner/src/github-app-broker.ts).
  In `cloudflare-access` and `oidc` modes a member may instead have connected
  their own GitHub user (Dashboard → Integrations → GitHub → GitHub user; see
  [the security model](../security/executor-and-repositories.md#github-user-authorization-member-access)).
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
  [`packages/contracts/src/github-user-authorization.ts`](../../packages/contracts/src/github-user-authorization.ts).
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
  in [`packages/contracts/src/decision-plane.ts`](../../packages/contracts/src/decision-plane.ts)).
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
  [`packages/contracts/src/github-repository-schemas.ts`](../../packages/contracts/src/github-repository-schemas.ts);
  the executable owner is
  [`apps/runner/src/github-repository-lister.ts`](../../apps/runner/src/github-repository-lister.ts).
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
    snapshot of at most 10,000 repositories, shared across installations and
    enforced per repository; past that `incomplete` is true, a warning says so,
    and the cursor does not reach further. `accounts[].repositoryCount` counts
    the repositories the snapshot holds, so the counts add up to its length. A
    configured installation without the Contents permission is reported with
    the same warning as a bound one. The API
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
  [`packages/contracts/src/github-repository-schemas.ts`](../../packages/contracts/src/github-repository-schemas.ts):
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
    [`apps/runner/src/github-repository-creator.ts`](../../apps/runner/src/github-repository-creator.ts).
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
