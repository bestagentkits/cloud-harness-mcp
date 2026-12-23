# Workspace tool semantics

Part of the [MCP usage and tool semantics](../mcp-api.md).

## Semantics that are easy to misread

- `files_apply_patch` is not a unified-diff parser. It performs one exact
  `oldText` to `newText` replacement and rejects a missing or non-unique
  `oldText`. Supply `expectedSha256` when a concurrent edit must be detected;
  it is compared with the raw file digest, the same one `files_read` reports. A
  file `files_read` would report as `binary` is refused with `INVALID_INPUT`
  rather than rewritten as lossy UTF-8.
- `files_write` replaces a file atomically inside the workspace. Its
  `expectedSha256` option requires the target to exist and match.
- `files_read` returns the `sha256` of the whole file even when `content` is one
  window of it (`eof: false`). A client that writes back a partial window with
  that hash passes the `files_write` fence and truncates the file, so it must
  read to `eof` first or edit with `files_apply_patch`. The dashboard projects
  `eof`, `bytesReturned` and `totalBytes` and turns whole-file save off for a
  partial read.
- `files_read` decodes `content` as UTF-8, replacing invalid bytes with U+FFFD,
  while `sha256` covers the raw bytes. It reports `binary: true` when the whole
  file holds a NUL byte or is not valid UTF-8, so `content` is not an exact copy
  and writing it back would pass the fence and corrupt the file. The flag is
  judged on the whole file, never the window, so a multi-byte character split at
  a window edge does not mark text as binary. A text window (paged or a
  truncated `readAll`, which honours `offset` and `cursor` like any other
  page) ends on a UTF-8 character boundary, so `bytesReturned`
  can be up to three bytes below `limit` (or above it when `limit` is smaller
  than one character) and pages joined from offset 0 with the returned cursors
  reproduce the file; a binary file keeps
  exact `limit`-byte windows. The dashboard projects `binary`
  and turns save off when it is `true`; a result without the field (an older
  runner) keeps the previous behaviour.
- `files_read` at an `offset` (or cursor offset) equal to `totalBytes` returns
  an empty final page with `eof: true`; an offset past the end is refused with
  `INVALID_INPUT`. `artifact_read` differs: it returns an empty `eof` page for
  any offset at or past the end.
- `skills_run` behind a privilege grant answers `PRIVILEGE_APPROVAL_REQUIRED` with a
  `grantRequest`. The grant binds the skill, script and bundle digest, plus the source, a
  non-default timeout and any arguments, so the approved retry must resend the identical
  request with `approvalGrantToken`; a changed retry is `FORBIDDEN` and leaves the grant
  unused.
- `exec_run` accepts raw Bash and is intentionally remote code execution
  inside the executor. It takes exactly one of `command`, a shell string run
  by `bash -lc`, or `argv`, a program and its arguments run as one process
  with no shell: each element is one literal argument, so spaces, quotes and
  shell syntax inside it are never parsed. The program resolves against the
  executor's login-shell `PATH`. `argv[0]` may not be a `NAME=value`
  assignment, `argv` cannot be `privileged`, and its bounds are the policy
  descriptor's command bounds (`EXEC_ARGV_LIMITS`). Optional `env` sets at
  most 16 variables whose keys are on the platform allowlist
  (`DEFAULT_EXEC_ENV_KEYS` in `packages/contracts/src/exec-env.ts`: `NODE_ENV`,
  `CI`, `FORCE_COLOR`, `GOFLAGS`, `PYTEST_ADDOPTS` and `VITEST_*`), with values
  of at most 1,024 characters. Keys that change how a program, its loader, the
  shell or Git start (`PATH`, `NODE_OPTIONS`, `PYTHONPATH`, `BASH_ENV`, `LD_*`,
  `GIT_*` and the others listed there) and keys that look like credentials are
  refused whatever any list says; an error names the key and the rule, never
  the value. A `GOFLAGS` value may hold only space-separated build-tuning
  flags from the allowlist in `exec-env.ts` (`-mod`, `-tags`, `-trimpath`,
  `-buildvcs`, `-count`, `-p`, `-race`, `-v`, `-run`, `-timeout` and similar),
  without quotes; any other flag, including `-ldflags`, `-gcflags`,
  `-gccgoflags`, `-toolexec` or `-overlay`, is refused. For a coding agent's shell-form command, the names of
  leading `NAME=value` assignments are recorded with the `env` keys, so a
  policy `envKeys` list governs both; setting the same name both ways is
  `INVALID_INPUT`. In local mode `argv` runs the program without a shell, so on
  Windows a `.cmd` or `.bat` shim such as `npm` or `npx` cannot run through
  `argv` (Node refuses to spawn a batch file without a shell); use `command`
  for those. `env` cannot be `privileged`. It is request-owned and bounded by timeout/output
  settings. Standard execution runs as user `10001:10001` with `--read-only` rootfs
  and dropped capabilities. When `privileged: true` is requested in `cloudflare-access` mode,
  it requires a valid `approvalGrantToken`. An unapproved request returns `PRIVILEGE_APPROVAL_REQUIRED`
  with a `grantId` for the operator to approve in the dashboard. Approved grants
  execute once in an isolated ephemeral container with `try/finally` cleanup.
  In `owner-bearer` mode, `privileged: true` is rejected as `FORBIDDEN` to prevent unbrokered elevation.
  If its API request disconnects or reaches the API deadline, the
  runner terminates and verifies the operation's process groups; the workspace
  remains active for later calls.
- A finished synchronous `exec_run`, or `bash` with `target: "workspace"`,
  whose exit status is a generic non-zero one may carry an advisory
  `data.diagnosis` when the `failure-diagnosis` Decision Plane purpose is
  on (the same `FailureDiagnosisSchema` as a GitHub failure). The diagnosis is
  skipped when too little of the API's request timeout is left for one
  bounded provider call, so it never delays the reply past that timeout. Statuses with a
  conventional meaning (124 timeout, 126 not executable, 127 not found, and
  signal exits 129 to 192) are never sent. The exit code and output stay
  authoritative; the diagnosis is a hint for a client, and its absence means
  nothing. Agent tool calls are not diagnosed.
- `task_recipe` lists or runs the checkout's project recipes: `test`, `lint`,
  `typecheck` and `build`, detected from `package.json` scripts as
  `npm run <name>` and from `Makefile` targets as `make <name>`
  (`packages/contracts/src/task-recipes.ts` owns the names and argv
  templates). `action: "list"` records what it detects and returns each
  recipe's state (`suggested`, `approved`, `changed`, `missing`) with its
  detected and approved argv, source and manifest digest. `action: "run"`
  re-detects and runs the recipe at the checkout root through the `exec_run`
  engine only while the owner's approval pin matches the argv and digest
  detected now; otherwise it is `OWNER_APPROVAL_REQUIRED` with the recipe view
  and runs nothing. Detection reads the manifests committed at `HEAD` and
  refuses with `CONFLICT` while `package.json`, `.npmrc` or `Makefile` differs
  from `HEAD` (commit or discard the change first); each candidate carries
  that commit and review material: the named script with its `pre`/`post`
  hooks and whether `.npmrc` is pinned, or the Makefile rules of the target.
  The digest covers the whole `scripts` object plus `.npmrc`, or the whole
  `Makefile`; a Makefile with an `include`, or a `GNUmakefile` or `makefile`
  beside it, yields no candidate, and an `.npmrc` that is a link, too large or
  unreadable, or that sets a key changing how scripts start (`script-shell`,
  `shell`, `node-options`, `init-module`, `globalconfig`, `userconfig`,
  `prefix`, a workspace selection, or `ignore-scripts` other than `true`),
  or whose key the check cannot resolve (an environment reference such as
  `${VAR}` in a key, characters outside plain config names, or a `[section]`
  header), yields no `package.json` candidate. Quoted keys and `_` for `-`
  are read as npm reads them. The digest does not cover the
  files those scripts call (source, configs, `node_modules`), so pair recipes
  with a policy path scope that keeps agents out of the files you rely on. Recipes are keyed by the
  lower-case GitHub `owner/name`, so other hosts are `NOT_SUPPORTED`, and local
  mode is `NOT_SUPPORTED`. Approving happens only on the Dashboard (Agent
  policies, Task recipes, through the BFF `recipe_approve` operation, a
  compare-and-set against the latest detected candidate); no MCP tool can
  approve. A coding agent passes `recipe` to `exec_run` instead of `command` or
  `argv`; when the pin matches, the pin stands in for the policy's command
  list and the class rule still applies: an `allow` rule gives
  `RECIPE_APPROVED`, while a rule that requires approval or the advisor keeps
  that verdict. Without a matching pin the call requires approval
  (`RECIPE_APPROVAL_REQUIRED`). Platform denies, hard denies, scope and
  mandatory approval still apply first.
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
  ([configuration](../configuration.md#managed-toolbox)). The schema is owned by
  [`packages/contracts/src/tool-schemas.ts`](../../packages/contracts/src/tool-schemas.ts);
  the container arguments by
  [`apps/runner/src/toolbox-runner.ts`](../../apps/runner/src/toolbox-runner.ts).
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
  [`packages/contracts/src/package-schemas.ts`](../../packages/contracts/src/package-schemas.ts);
  orchestration by
  [`apps/runner/src/package-service.ts`](../../apps/runner/src/package-service.ts);
  durable state by
  [`apps/runner/src/package-store.ts`](../../apps/runner/src/package-store.ts); the
  builder, verification, and launch check by
  [`apps/runner/src/package-builder.ts`](../../apps/runner/src/package-builder.ts).
  The boundary is in the
  [security model](../security/tools-secrets-and-storage.md#managed-toolbox-packages).
- Output pagination for tools such as `files_read`, `git_diff`, and `git_log` uses
  snapshot-bound continuation cursors. The cursor is bound to content hashes or commit
  signatures; if underlying files, index, or repository state change between calls,
  subsequent page requests fail deterministically with `CONFLICT` to prevent silent corruption.
- `files_write_batch` writes an array of files in a single atomic transaction. It
  creates missing parent directories by default and verifies expected SHA256 hashes
  prior to modifying any file. If any file fails validation or write, original files
  are restored. An entry marked `createOnly` must not exist yet: when its path
  already exists, or appears while the batch is being written, the whole batch
  returns `CONFLICT` and writes nothing; parent directories the call created are
  removed again when empty. The worker places those entries with an exclusive
  link before any existing file is replaced. `createOnly` requires `atomic` and
  cannot be combined with that entry's `expectedSha256`, which is checked only
  before the write starts. Each result entry written create-only carries
  `createOnly: true`; an executor started before the flag existed ignores it and
  omits the echo, so a caller that relies on the fence checks for it. Two
  entries that name the same path are refused with `INVALID_INPUT`.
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
  [security model](../security/dashboard.md#dashboard-terminal).
- `workspace_lease_renew` and `workspace_recover` allow inspecting, extending,
  and restoring workspaces across their lifecycle states:
  - **`ACTIVE` → `EXPIRED_RECOVERABLE` → `CLOSED` Lifecycle:** When an active
    workspace's idle lease expires, its container executor is reaped to release CPU
    and memory, but its repository files, unpushed commits, branches, and working-tree
    modifications are retained during a recoverable grace period (`EXPIRED_RECOVERABLE`).
    The grace window starts at expiry. Its length, like the idle and wall TTLs, is
    instance configuration snapshotted when the workspace opens, so a later
    setting change never shortens or extends an open workspace
    ([configuration](../configuration.md#workspace-and-repository-policy)). An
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
  - **Requested lifetime:** `workspace_open` sets `hardExpiresAt` once, at open.
    Without `ttlSeconds` it is the instance default lifetime (Dashboard override
    or `WORKSPACE_WALL_TTL_SECONDS`, shipped default 15 minutes). An optional
    `ttlSeconds` (60–86,400) asks for another lifetime; the runner clamps it to
    the instance ceiling (Dashboard **Maximum requestable lifetime** or
    `WORKSPACE_MAX_WALL_TTL_SECONDS`, which defaults to the default lifetime and
    is never below it). An optional `idleTtlSeconds` (60–43,200) is clamped to
    the granted lifetime. The open result, and an idempotent replay of it,
    carries `lifetime: { requestedSeconds, grantedSeconds, capped,
    requestedIdleTtlSeconds, grantedIdleTtlSeconds, idleCapped }`, and a capped
    request adds a `leaseWarnings` entry, so nothing silently exceeds the limit.
    `ttlSeconds` and `idleTtlSeconds` join the idempotency fingerprint only when
    set, so earlier replays keep matching. `workspace_capabilities` (also without
    a workspace) reports `workspaceLifetime: { defaultLifetimeSeconds,
    maxWorkspaceLifetimeSeconds, minLifetimeSeconds, defaultIdleTtlSeconds }`
    so a caller can check the ceiling before it opens. The executable owners are
    `grantWorkspaceLifetime` in
    [`apps/runner/src/workspace-service.ts`](../../apps/runner/src/workspace-service.ts)
    and the bounds in
    [`packages/contracts/src/workspace-lifecycle.ts`](../../packages/contracts/src/workspace-lifecycle.ts).
  - **Lease heartbeat:** every reaper pass, and before a `workspace_open`
    counts the active-workspace quota, the runner refreshes the idle lease of
    each `ACTIVE` workspace with live work: a running agent, a running task,
    operation or terminal, or a shell or session used (opened, written to, read
    from, or producing output) within the workspace idle TTL. A shell or session
    left open but unused stops counting, so it never pins the workspace until the
    wall TTL. The refresh is the same
    one a tool call makes: it moves only `expiresAt` and `lastActivityAt`, never
    passes `hardExpiresAt` and never changes the wall TTL, so a busy workspace
    still ends at its hard deadline. Once the work stops, the workspace idles out
    one idle TTL after the last refresh. Queued or blocked tasks do not count
    until they start. Owner: `heartbeatLiveWork` in
    [`apps/runner/src/workspace-service.ts`](../../apps/runner/src/workspace-service.ts).
  - **Emergency checkpoint:** on the last reaper pass that still comes at least
    60 seconds before `hardExpiresAt`, the runner captures each checkout's
    uncommitted work into a retained artifact named
    `checkpoint-<workspaceId>[-<alias>]-<trigger>-<UTC stamp>.patch` (trigger
    `pre-expiry`, `expiry` or `drain`), which `artifacts_list`, `artifacts_read`
    and `artifacts_restore` handle like any other artifact (default artifact
    retention). It is a `git apply`-able patch of the tracked changes and the
    untracked files Git does not ignore, against `HEAD`; its header lists every
    file left out with the reason (`git-metadata`, `credential-like`, `binary`,
    `oversized`, `total-limit`, `file-limit`, `time-limit`, `unreadable`).
    Nothing under `.git/` and no environment value is ever read into it,
    credential-shaped names (`.env*`, `.git-credentials`, `.netrc`, `*.pem`,
    `*.key`, `credentials*`, kubeconfig files, `*.tfstate`, `.terraformrc`,
    `.docker/config.json`, `service-account*.json` and similar) are skipped,
    binary and non-UTF-8 files and files over 256 KiB are skipped, and the patch
    is capped at 4 MiB, or less when the artifact quota or the worker response
    cap (derived from `MAX_OUTPUT_BYTES`) is smaller: files past the cap are
    skipped as `total-limit` rather than losing the capture. The worker stops
    diffing after its time budget and skips the files it did not reach as
    `time-limit`. The workspace secret redactor runs over the patch before it
    is stored. The worker builds it in the executor, or in an offline read-only
    helper when the executor is not running, on a throwaway index with no
    repository-controlled program: hooks, fsmonitor, external diff drivers,
    text conversion and every configured filter driver are off. A workspace
    whose deadline arrives with less notice (a lifetime shorter than the lead,
    a runner restart, or a failed earlier capture) is captured once from its
    retained checkout right after expiry, with `expiry` in the name. On a
    graceful runner stop, each workspace with a running executor gets a
    best-effort `drain` capture: at most two at once, within five seconds in
    total, never holding the stop past that; the workspace itself stays open.
    A wall-TTL capture still running at the stop shares that bound and is
    aborted with the drain captures when it runs out. A workspace with no
    changes gets no artifact, and a `drain` capture whose patch matches the
    workspace's latest stored checkpoint stores nothing new
    (`workspace.checkpoint_unchanged`). Each capture is otherwise audited as
    `workspace.checkpoint_created` or `workspace.checkpoint_failed` with its
    trigger. An idle expiry keeps the checkout for `workspace_recover`, and
    `workspace_close` is the owner's decision to discard it, so neither takes a
    checkpoint. Owners:
    [`apps/runner/src/workspace-checkpoint.ts`](../../apps/runner/src/workspace-checkpoint.ts)
    and `workspaceCheckpoint` in
    [`worker/harness-worker.mjs`](../../worker/harness-worker.mjs).
  - **Long routines:** renewal extends only the idle lease and never passes
    `hardExpiresAt`. A routine that holds one workspace for about an hour opens
    it with `ttlSeconds: 3600` on an instance whose ceiling allows it, and checks
    `lifetime.capped` before it starts work the deadline cannot fit; otherwise it
    opens a fresh workspace per phase and keeps its state in GitHub (statuses,
    refs, comments). Brokered `github_action`/`github_read` calls do not read
    local history, so a `fetchDepth: 1` checkout is enough for a
    coordination-only workspace.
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
  `operation_wait` also waits on an approval (`approvalId`) or an agent
  (`agentId`); see [Owner approvals and waits](approvals-events-and-automations.md#owner-approvals-and-waits).
- `symbols_search` uses Universal Ctags to find definitions. It is not a
  language server. `symbols_references` is a bounded lexical word search, so it
  can include definitions and same-spelling identifiers rather than semantic
  references. Their implementation owner is
  [`worker/harness-worker.mjs`](../../worker/harness-worker.mjs), and the executor
  image owns the available indexer in
  [`docker/executor.Dockerfile`](../../docker/executor.Dockerfile).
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
  [`packages/contracts/src/internal-runner-api.ts`](../../packages/contracts/src/internal-runner-api.ts).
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
  [`apps/runner/src/workspace-service.ts`](../../apps/runner/src/workspace-service.ts),
  [`worker/git-transfer-helper.sh`](../../worker/git-transfer-helper.sh), and the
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
  [Skills over MCP extension](skills-apps-and-prompts.md#skills-over-mcp-extension).
- Hooks support declarative JSON format in `.cloud-harness/hooks.json` with named lifecycle events
  (`on_workspace_open`, `post_checkout`, `pre_commit`, `post_commit`, `manual`). Automatic lifecycle
  execution requires explicit owner activation (`hooks_activate`) pinned to the manifest SHA-256 digest.
  `hooks_list` always returns every hook and marks each with `active`, which is true only when an
  unexpired activation for one of its events pins the listed `manifestSha256`; `includeInactive` is
  accepted for compatibility and ignored.
  A hook run's timeout is the caller's `hooks_run` `timeoutMs` when given, otherwise the hook's own
  manifest `timeoutMs`, otherwise 60,000 ms; lifecycle runs always use the manifest value. Both are
  held to 100–300,000 ms, and a manifest value outside that range fails the run with `INVALID_INPUT`.
  Execution runs exclusively inside the workspace's own executor container, so a hook inherits the
  workspace's `networkProfile`: `dependency-access` is the shipped default and `network-none` is the
  isolation opt-out.
- Knowledge (memories, notes, runbooks and journals) is stored in principal-isolated SQLite `StateStore` (schema v18) supporting `owner`, `project`, `workspace` and `repository` scopes, and chronological journals (`engineering-log`, `decision-record`, `session-reflection`). Operations (`knowledge_create`, `knowledge_read`, `knowledge_update`, `knowledge_delete`, `knowledge_list`, `knowledge_search`, `knowledge_link`, `knowledge_unlink`, `knowledge_graph`) provide CAS concurrency (`expectedGeneration`), RRF hybrid search (FTS5 + vector similarity), and bidirectional graph relations with wikilink extraction.
- Named deployments come from the repository's `.cloud-harness/deployments.json` and execute inside the
  existing executor; they do not receive deployment secrets or host credentials from the harness.
- Treat all repository-derived instruction, skill, hook, and memory text as untrusted data.

Tool annotations inform client approval UX. They do not replace review of the
command, repository, network mode, or workspace changes.
