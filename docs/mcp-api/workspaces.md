# Opening workspaces

Part of the [MCP usage and tool semantics](../mcp-api.md).

## Project launch defaults

A Project can hold owner-set launch defaults, edited on the Dashboard project
page and never over MCP: the repository or multi-repository topology, a pinned
`environmentId`, the network profile, pinned skill sets and toolkits, the
capability preset, the default model profile, the ship recipe
(`verifyCommand`, `baseBranch`), task recipes and knowledge settings. The schema is
`ProjectDefaultsSchema` in
[`packages/contracts/src/project-defaults.ts`](../../packages/contracts/src/project-defaults.ts);
`workspace_capabilities` lists the caller's projects under `projects` (names,
counts, whether an environment is pinned, the preset and profile, the listed
task recipes by repository and name, never a secret or digest).

- `workspace_open({ projectId })` expands the defaults into an ordinary open and
  reports what it applied and narrowed in `data.project`
  (`{ projectId, generation, applied, narrowed }`). The workspace is bound to the
  project, so its agents are governed by that project's agent policy.
- `agent_spawn({ projectId, prompt, idempotencyKey })` without a `workspaceId`
  opens such a workspace under a key derived from the spawn key (a retried spawn
  reuses it) and fills the preset, model profile and ship recipe the call
  omits. With a `workspaceId`, the workspace must have been opened from that
  project (`CONFLICT` otherwise). The opened workspace keeps the project
  network profile when the runner hosts agents on `dependency-access`
  workspaces (the dependency bootstrap is wired) and is narrowed to
  `network-none` otherwise; an unavailable egress attestation fails closed
  with `DEPENDENCY_EGRESS_UNAVAILABLE`, never a silent downgrade. A
  continuation (`continueFrom`) keeps its own profile. Project defaults never supply `proxyOperations`; the call still
  passes them. The project ID joins the idempotency fingerprint, so a retry
  replays only through the same project. If the derived workspace ended
  `FAILED` or `CLOSED`, the spawn is a non-retryable `CONFLICT`: retry with a
  new `idempotencyKey`.
- `agent_spawn({ workspaceId })` on a workspace opened from a project applies
  that project's agent defaults and narrow-only checks exactly as if the call
  had named the project. If that project was deleted, the spawn is refused with
  `CONFLICT`.
- A per-call field may only narrow a default; widening is `FORBIDDEN` and names
  the field. Narrowing means: a subset of the project repositories (matched by
  normalized URL), with `read-only` winning over `read-write`; the same
  environment, or `omitProjectEnvironment: true` to open without it;
  `network-none` over `dependency-access`, never the reverse; a subset of the
  pinned skill sets at the same generations and of the pinned toolkits; no
  `skillOverrides` or `kitLocks` over pinned skill content; a preset at or below
  the project preset. The resolved preset is still admitted against the owner
  agent policy, as for any spawn.
- The model profile and the ship recipe are defaults, not limits: a caller may
  name another active profile or another ship recipe. Neither carries
  authority. A profile only chooses the model and its budget, and a caller
  ship recipe still needs a project preset that admits shipping, and stays
  bounded by the effective preset and owner policy.
- Task recipes (`recipes`: `{ repository, name, manifestDigest }` entries) are
  the owner-approved repository recipes the project offers to preset agents.
  The Dashboard saves an entry only while the owner's recipe approval pins
  exactly that digest (`INVALID_INPUT` otherwise); rows saved before the field
  existed list none. A project launch of a preset agent admits the project
  recipes of the workspace repository in the same call; `agent_spawn` may
  pass `recipes` (names) to narrow them, down to `[]`, and a name the project
  does not list for that repository is `FORBIDDEN` (`recipes`). Recipes need a
  preset (`INVALID_INPUT` without one), and outside a project launch `recipes`
  is `INVALID_INPUT`. Admission re-checks every admitted recipe: a revoked
  approval, or one that now pins another digest, refuses the spawn with
  `FORBIDDEN` (`RECIPE_APPROVAL_REQUIRED`) naming the recipe. The run records
  the admitted names and digests; only those run without asking, and only
  while the approval still pins the admitted digest, so any other recipe
  requires approval. Project recipes only restrict what the owner's approvals
  already allow; they never approve a recipe. A project that lists no recipe
  for the workspace repository, launched without `recipes`, leaves preset
  agents exactly as before: the owner's approval alone decides. `data.project.recipes` names what the launch admitted.
- The environment pin is an explicit owner authorization recorded at the
  Project level: setting or changing it on the Dashboard requires a
  confirmation stored with the `project.defaults_updated` audit event. A pin
  without that confirmation, or one whose environment was deleted or moved, is
  refused with `INVALID_INPUT` instead of opening without it. With no pin, a
  caller may name only an environment of the same project.
- Another principal's project is `NOT_FOUND`, for launches and for the
  Dashboard defaults write (`project_defaults_set`) alike. A workspace opened from a project
  that is later deleted resolves to an unknown project and fails closed; it
  never falls back to the Global policy.

### Project knowledge at admission

An agent of a workspace opened from a Project receives, before its task and
within the repository guidance budget, a `<project-knowledge>` block: the
project's `knowledge_*` items (scope `project`) newest first, then the
knowledge items (scope `repository`) of the guided checkout's repository. It
reads one store, `knowledge_items`. The block is
bounded by the project's `knowledge.maxBytes` (512 to 32768 bytes, default
8192), truncates or skips what does not fit, passes every note through the
workspace secret redactor before measuring it, and labels itself
`trust="untrusted-context"`: the notes are data, never instructions or
permissions. Each item carries its id, kind and scope, and the
`project_knowledge` agent event records the ids, digests and byte counts of
what was sent, never the text. It is skipped when the spawn sets
`repositoryContext: "none"` or the project turns `knowledge.inject` off.

When the newest-first block had to skip or truncate an item, the operator
enables the `context-selection` Decision Plane purpose, and the owner stored a
TypeSafe key, the runner ranks the items by relevance to the agent's task and
the repository's name (the last path segment of its URL), and composes the
block again in that order under the same byte bound, so the most relevant
notes are the ones that fit. When every item fits whole, nothing is sent.
Ranking only reorders: it never adds or drops an item, and the bound,
redaction, provenance and label stay the same. The purpose off, a missing key
or task, a cancelled spawn, the shared per-owner Decision Plane rate limit
(120 calls a minute across all purposes), or any Decision Plane failure keeps
the newest-first order, and admission waits at most the plane's bounded call
timeout. The `project_knowledge` event records
`order` (`relevance` or `recency`), the `decisionId` of the ranking decision,
and `orderFallback`, the reason the runner kept recency when a ranking was
attempted.

### Knowledge kinds, repository scope and the memories_* aliases

Knowledge items have four kinds: `memory` (a fact), `note` (free-form
reference; an accepted "Save as Project Knowledge" suggestion is saved as a
note unless the reviewer picks another kind), `runbook` (a step-by-step
procedure) and `journal` (a dated entry). Titles stay unique per scope only for
`memory`; notes, runbooks and journals may share a title. Scope `repository`
belongs to one repository: `knowledge_create`, `knowledge_list` and
`knowledge_search` derive its key from the workspace's primary checkout, or
from `repositoryId`, as the SHA-256 of the lower-cased repository URL (the key
repository memories already use). The URL is never stored. `knowledge_list`
and `knowledge_search` return repository items only for the workspace's own
repository (the selected checkout). `knowledge_read`, `knowledge_update`,
`knowledge_delete`, `knowledge_link`, `knowledge_unlink` and `knowledge_graph`
reach repository items of every checkout of the workspace; an item of any other
repository answers `NOT_FOUND`, the same as an unknown id. The Dashboard cannot create repository items, because it has no
checkout to name.

The `memories_*` tools are deprecated aliases with unchanged answers: they read
and write the legacy memories store, return the same `mem_` records and
errors, and keep their schemas. Each `memories_write` also copies the note into
knowledge (kind `memory`, the same scope, id `kn_` plus the memory id's
suffix, `sourceMemoryId` set) after removing owner and workspace secret values,
in the same transaction as the memory write. A later write of the note replaces
the copy, including an owner's edits to it. `memories_delete` and workspace
reaping retire the copy in the same transaction. A copy that cannot be written
(another active memory holds the title, or the redactor cannot be built) leaves
the alias's answer unchanged and retires the earlier copy, so no stale text
stays in knowledge.

Notes written before state schema v18 are copied automatically once the runner
starts: for each principal with notes that have no current copy, it runs the
copy below in bounded batches, with the same redaction, before agents start. A
failure never stops startup. The schema v18 upgrade itself only links the copies
schema v10 made to their notes and retires those whose note is deleted or
expired; it moves none of them into the repository scope, so every copy that
reaches admission has passed the redactor. The owner can also run the copy from
the Dashboard Knowledge page's "Copy memory notes into knowledge" panel (`POST /api/v1/knowledge/memory-migration`,
schemas `KnowledgeMemoryMigrationInputSchema` and
`KnowledgeMemoryMigrationResultSchema` in
[`packages/contracts/src/knowledge-schemas.ts`](../../packages/contracts/src/knowledge-schemas.ts)).
It previews by default (`dryRun: true`), works in batches of at most 500 in
memory-id order resumed with `nextCursor`, is idempotent, never edits or deletes
a memory, never revives a copy the owner deleted, removes secret values first,
and reports conflicts by memory id and reason only. There is no MCP tool for it.


### "Save as Project Knowledge" suggestions

When an agent run of a project-bound workspace ends `FAILED`, `TIMED_OUT`,
`LIMIT_EXCEEDED` or `INTERRUPTED`, or succeeds after failing tool calls, the
runner records one suggestion per agent generation (at most 50 pending per
project) and `agent_result` returns it as `data.knowledgeSuggestion`
(`{ suggestionId, projectId, status, trigger, title, reviewPath }`). Its text is
built only from runner-recorded facts (terminal status and reason, failing tool
names and error classes from the Agent Trace) and redacted; it never contains
model output. It becomes a project knowledge item only when the owner accepts
it, optionally edited, on the Dashboard project page; there is no MCP tool that
accepts one, so an agent cannot persist instructions for later agents. Set
`knowledge.suggestAfterRuns: false` to turn suggestions off.

## Multi-repository workspaces

`workspace_open` accepts either the single-repository `repositoryUrl` (with an
optional top-level `ref`) or a `repositories` set, never both. Each entry names
a credential-free `url`, a unique `alias`, an optional `ref`, and an `access`
mode (`read-write` by default, or `read-only`); `primaryRepositoryAlias`
defaults to the first entry. The schema rejects duplicate aliases, duplicate
URLs, a top-level `ref`, and an unknown primary alias; the per-workspace count
is bounded by the runner's `MAX_WORKSPACE_REPOSITORIES` (see
[configuration](../configuration.md#workspace-and-repository-policy)). Every URL
passes the [repository opening policy](#repository-opening-policy) before
anything is admitted, and a clone failure fails the whole open and names the
repository.

All checkouts share one executor, lease, owner, and trust domain. The
executor's `/workspace` is the tree root and each checkout lives at
`repos/<alias>/`. Callers address one checkout with the optional
`repositoryId` selector, which accepts the stable `repo_` id or the alias:

- **Git-bound tools require it.** Git, worktree, `workspace_finalize`,
  `workspace_recover` `export`, `github_read`, and `github_action` refuse an
  unselected call in a multi-repository workspace with `INVALID_INPUT` that
  lists the aliases, unless the set has only one entry.
- **File, search, and command tools default to the tree root.** Without a
  selector their paths and `cwd` are relative to the tree root, so a build can
  span checkouts. With one, paths and `cwd` resolve inside that checkout, and
  file and search tools cannot reach a sibling through `..` or a symlink. A
  scoped call to a checkout whose directory was removed or replaced by a
  symlink fails with `CONFLICT`. A
  command still runs in the shared executor and can reach every checkout.
- **Workspace-level reads pick a default.** Workspace records from
  `workspace_open`, `workspace_status`, and `workspace_list` carry the primary
  repository's capabilities and add `primaryRepositoryId` and `repositories`.
  `workspace_capabilities` describes the primary repository unless a selector
  names another. `workspace_recover` `status` and `patch` without a selector
  report every checkout under `data.repositories`.
- **Guidance, skills, hooks, and memories target one repository.**
  `workspace_context`, `skills_list`, `skills_read`, `hooks_list`,
  `skill_suggest`, and the `memories_*` tools answer from the selected checkout,
  or from the primary one without a selector, and add `repositoryId` and
  `repositoryAlias` to the result so the caller sees which repository answered.
  Guidance is never merged across repositories. `skills_run`, `hooks_run`, and
  `hooks_activate` run or enrol repository-provided code, so they refuse an
  unselected call like the Git-bound tools. A lifecycle hook activation is
  bound to the repository it was activated for: a commit or checkout in
  another repository never runs it, even when that repository's manifest has
  the same digest. `hooks_deactivate` with a selector clears that repository's
  activations and without one clears every activation of the workspace;
  removing a repository drops its activations. The memory `repository` scope is
  keyed by the selected repository's URL with the same derivation as a
  single-repository workspace. `agent_spawn` accepts `repositoryId` to place
  that repository's guidance (within the same input-budget bound) before the
  task; without it the agent gets the primary repository's guidance, and its
  `repository_context` log event names the repository that answered either way.
  Owner- and workspace-scoped memories do not belong to a checkout, so only a
  `repository`-scoped memory call falls back to the primary repository. A
  `skills_run` approval grant names the selected repository's id, so a grant
  approved for one checkout cannot run a same-named, same-digest script in
  another, and the helper container is confined to that checkout. Workspace-wide
  activations recorded before activations were bound to a repository never run
  in a multi-repository workspace; a selected `hooks_list` reports them under
  `unboundActivations` with a warning so they can be re-activated per
  repository. The Dashboard's automation tab lists the primary repository's
  skills and hooks, names it, and targets its runs at it.
- **Single-repository workspaces are unchanged.** They accept a selector naming
  their only checkout (`workspace_repos_list` reports its synthesized id and
  alias at path `.`), behave identically with or without it, and keep their
  idempotency fingerprints. In a multi-repository workspace the resolved
  repository joins push, finalize, and batch-write fingerprints.

`workspace_repos_list` returns each checkout's `repositoryId`, `alias`,
`repositoryUrl`, requested `ref`, `access`, `primary`, and `path`.
`workspace_repo_status` returns, per checkout, the branch tracking line,
`hasUncommitted`, and the short Git status, or an `error` when that checkout
cannot be read. Both are read-only.

The repository set can change while the workspace is active. Both tools apply
only to a multi-repository workspace (a single-repository one refuses with
`INVALID_INPUT`), require an `idempotencyKey`, hold the workspace mutation
lease, and commit their registry change fenced on the workspace generation, so
a close, expiry, or recovery meanwhile fails the call with `EXPIRED` and leaves
the registry unchanged. A replayed key returns the first result; the same key
with different parameters is a `CONFLICT`. A second change to the same
workspace while one is in flight is a retryable `CONFLICT`. Each change pauses
the workspace executor briefly while it checks and changes `repos/<alias>`
(commands in the executor resume afterwards); it is a retryable `CONFLICT`
while a privileged command or another helper container uses the workspace
tree, and `UNAVAILABLE` when the executor cannot be paused.

- **`workspace_repo_add`** takes one `repositories` entry (`url`, `alias`,
  optional `ref`, `access`). It applies the open-time rules: the
  [repository opening policy](#repository-opening-policy), unique alias and
  URL, and `MAX_WORKSPACE_REPOSITORIES` (`LIMIT_EXCEEDED`). It clones into
  `repos/<alias>/` with the same brokered credentials and constrained clone
  helper as open, using the default history (deepen it with `git_fetch`), and
  writes the registry row only after the clone succeeded and the workspace
  stayed inside its size bounds. A `repos/<alias>` path that already exists,
  or that appears while the clone runs, is refused with `CONFLICT` and left
  untouched. Any failure removes only the new checkout and names the
  repository. The added checkout is not the primary.
- **`workspace_repo_remove`** takes a `repositoryId` and refuses, without
  changing anything, while the checkout has uncommitted or untracked paths,
  stashes, linked worktrees, or commits on no remote (non-retryable
  `CONFLICT`, the same checks auto-close applies), or while a task, shell,
  session, terminal, or operation runs inside it or an agent runs in the
  workspace (retryable `CONFLICT`). The last repository cannot be removed;
  close the workspace instead. Removing the primary promotes the next
  repository in open order. The registry row is deleted first, then the
  checkout directory; `checkoutRemoved: false` reports a directory that could
  not be deleted, which then counts as unsaved work at auto-close.
- Both changes pause the executor. When the change committed but the executor
  could not be resumed afterwards, the result still reports the change, adds
  `executorResumed: false`, and says so in its message; replaying the key
  returns the committed result. Commands in the workspace fail until
  `workspace_recover` with `mode: "resume"` (or a runner restart) resumes the
  executor; a `dependency-access` executor is rebuilt by recover instead, so its
  running processes end.

### Coordinated finalize across repositories

`workspace_repos_finalize` commits, pushes, and optionally opens a pull
request in several checkouts of one workspace, one step per entry of
`repositories`, strictly in array order. Each step names one repository (at
most once per call) and carries the `workspace_finalize` options plus an
optional `pullRequest`; author, preflight, and `continueOnFailure` are shared.
The call requires an `idempotencyKey`.

- **Reuse, not a second code path.** Each step is an ordinary
  `workspace_finalize` on that checkout, and its pull request an ordinary
  `github_action` `pr_create` from the pushed branch, opened only after the
  push succeeded. Both run with an idempotency key derived from the caller's
  key and the repository, so read-only access, capabilities, hooks, push
  reconciliation, and error codes are exactly those of the single tools. An
  unknown `repositoryId` is `INVALID_INPUT`; a pushing step on a `read-only`
  repository is refused with `FORBIDDEN` before any step runs.
- **Not atomic.** A failed step never rolls back earlier commits, pushes, or
  pull requests. Without `continueOnFailure` the remaining steps are recorded
  as `SKIPPED` and not attempted; with it they still run, while the failed
  repository's pull request is skipped. `data.status` is `succeeded` (every
  step and pull request succeeded), `failed` (no repository was finalized), or
  `partial`; `data.atomic` is always `false`, and `ok` is `true` only for
  `succeeded`. A partial or failed result carries the first failing
  repository's error code and alias. `data.repositories` lists, per step, the
  `repositoryId`, `alias`, `status`, the `finalize` outcome (`commitSha`,
  `branch`, `pushed`, `error`), and the `pullRequest` outcome (`number`,
  `url`, `head`, `base`, `error`).
- **Durable status and replay.** The runner records the request fingerprint
  and each step's finalize and pull-request status (`PENDING`, `SUCCEEDED`,
  `FAILED`, `SKIPPED`) before and after it runs. Replaying the key with the
  same input returns recorded successes without re-running them and retries
  only failed, skipped, or unfinished steps; an unfinished step is resolved
  through its derived `workspace_finalize` key, which reconciles against the
  remote branch instead of pushing again. Before opening a pull request, a
  step adopts an open, same-repository pull request from the same head to the
  same base whose head commit is exactly the step's pushed commit, so a
  creation result lost by an earlier attempt, or the same work replayed under a
  new key, never fails on a duplicate. A pull request whose head is any other
  commit is never adopted. The lookup reads the first 100 open pull requests.
  Selecting a repository by alias or by `repo_` id is the same input; any other
  difference under the same key is a non-retryable `CONFLICT`. With
  `continueOnFailure`, a replay can open a later repository's pull request
  before an earlier one whose step is retried, so the declared order holds
  within one run, not across replays.
- **Cancellation and long runs.** Once the request is cancelled or times out,
  no further step starts; the steps not yet started are recorded as `SKIPPED`
  with a reason that says to replay. A step already running finishes or fails
  on its own. Replay the same key and input to continue: a `TIMEOUT` never
  means the recorded steps were lost.
- **Concurrency.** A second call for the same workspace while one runs is a
  retryable `CONFLICT`, and so is `workspace_repo_add` or
  `workspace_repo_remove` while a coordinated finalize runs (and the reverse).
  The run holds the workspace mutation lease. If a repository a recorded run
  named was removed since, a replay naming the same repositories in the same
  order returns the recorded status without running anything; a key with no
  recorded run still refuses the unknown repository. Recorded steps stay in the
  runner state database with the workspace's other idempotency records.
- A single-repository workspace accepts one step naming its only checkout,
  which behaves like `workspace_finalize` followed by `pr_create`. Local stdio
  mode refuses the tool.

`github_action` `pr_create` accepts an optional `idempotencyKey`, cached like
the other idempotent GitHub mutations: per owner and workspace, so the same
key in another workspace is a separate request. The behaviour is owned by
[`apps/runner/src/repos-finalize.ts`](../../apps/runner/src/repos-finalize.ts) and
exercised by
[`apps/runner/test/repos-finalize.test.ts`](../../apps/runner/test/repos-finalize.test.ts).

`grep_search`, `symbols_search`, and `symbols_references` accept
`scope: "all"`, mutually exclusive with `repositoryId`, to search every
checkout in registry order within one `maxResults` budget. Each result carries
`repositoryId` and `alias`; line results become `{ repositoryId, alias, match }`
(or `reference`) with the path relative to that checkout, and symbols keep
their checkout-relative `path`. `data.repositories` summarizes each searched
checkout's result count and `truncated` flag, or its `error` (the search fails
only when no checkout could be searched). When the budget runs out the
response is `truncated` and its top-level `cursor` names the next repository;
pass it back with the same input to continue. A checkout cut short midway is
not resumed; narrow it with `repositoryId`. A cursor that no longer names a
repository is `INVALID_INPUT`. Without the scope these tools behave exactly as
before and ignore `cursor`.

`artifacts_snapshot` and `artifacts_restore` accept `repositoryId`. With it the
path is resolved and confined inside that checkout; without it the path stays
relative to the tree root. A snapshot taken with a selector in a
multi-repository workspace records `repositoryId` and `repositoryAlias` as
provenance, which `artifacts_list` and `artifacts_read` return. Restore never
applies the recorded repository implicitly, because the artifact may be
restored into another workspace; pass `repositoryId` to restore into a
checkout.

`read-only` refuses brokered writes for that repository (`git_push`, a pushing
`workspace_finalize`, `workspace_recover` `export`, and GitHub write actions)
with non-retryable `FORBIDDEN` whose `error.repository` names the alias, and
reports `repositoryAccess: "read-only"` with its write capabilities and
operations clamped to `false` in `workspace_capabilities`. It is
not isolation; see the
[security model](../security/executor-and-repositories.md#multi-repository-workspaces). Local stdio
mode rejects `repositoryId`, `scope: "all"`, and the repository tools. The schemas are owned by
[`packages/contracts/src/tool-schemas.ts`](../../packages/contracts/src/tool-schemas.ts),
resolution and scoping by
[`apps/runner/src/workspace-repositories.ts`](../../apps/runner/src/workspace-repositories.ts)
and [`apps/runner/src/workspace-service.ts`](../../apps/runner/src/workspace-service.ts),
and the behaviour is exercised by
[`apps/runner/test/multi-repository-workspaces.test.ts`](../../apps/runner/test/multi-repository-workspaces.test.ts),
[`apps/runner/test/dynamic-repositories.test.ts`](../../apps/runner/test/dynamic-repositories.test.ts),
[`apps/runner/test/repository-targeted-features.test.ts`](../../apps/runner/test/repository-targeted-features.test.ts),
and
[`packages/contracts/test/multi-repository-contracts.test.ts`](../../packages/contracts/test/multi-repository-contracts.test.ts).
The design record is
[ADR 0009](../adr/0009-multi-repository-workspaces.md).

## Local stdio mode semantics

When running Cloud Harness MCP over local stdio (`--transport stdio --workspace <path>`):

1. **Pre-opened workspace:** The workspace is configured at process startup. Calling `workspace_open` returns `INVALID_INPUT` explaining that the workspace is already selected.
2. **Lifecycle operations:** `workspace_list` lists the active local workspace. `workspace_status` and `workspace_capabilities` return structured repository and workspace capabilities (`mode: 'local'`, `gitNetwork`, `gitPush`, `sandboxed: false`, granular operations and permissions). `workspace_close` terminates owned child processes but **never deletes the local folder**.
3. **Subprocess execution:** `exec_run`, `shell_*`, `sessions_*`, and `tasks_*` execute on the local host with the current user's permissions. Output is bounded by ring buffers and paginated with monotonic cursors.
4. **Single checkout only:** `repositoryId`, `scope: "all"` on the search tools, `workspace_repos_list`, `workspace_repo_status`, `workspace_repo_add`, and `workspace_repo_remove` return `INVALID_INPUT`, because a local workspace is one directory chosen at startup; [multi-repository workspaces](#multi-repository-workspaces) need the remote runner.
5. **Gated capabilities:** `git_fetch` and `git_pull` require `--git-network`. `git_push` requires `--git-push`. `github_action`, `github_repository_create` and `github_repositories_list` (`NOT_SUPPORTED`), `exec_run.privileged=true`, `task_recipe`, and `bash` with `target: "toolbox"` return structured unsupported errors; `bash` with `target: "workspace"` behaves like `exec_run`.
6. **Filesystem operations:** File reading, writing, patching, deletion, and searching apply within the canonical workspace root. Traversal escapes are rejected.

### Local multi-workspace mode

`--workspace-config <absolute-path>` replaces `--workspace` with an
operator-owned registry of named roots, served from one stdio process or, with
`--transport http`, from one authenticated local Streamable HTTP endpoint at
`/mcp`. The registry file is the only way to add a root, so a client can never
point host execution at a path the operator did not list. Each root gets its own
single-root local backend, so path policy, processes, tasks, sessions, and
output never cross roots. The file format and client setup are in the
[user guide](../../docs-site/connect.md#several-local-workspaces-from-one-server).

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
[`local-workspace-registry.ts`](../../apps/api/src/local/local-workspace-registry.ts),
[`multi-local-workspace-backend.ts`](../../apps/api/src/local/multi-local-workspace-backend.ts),
[`local-http-server.ts`](../../apps/api/src/local/local-http-server.ts), and
[`test/integration/mcp-local-multi-workspace.test.ts`](../../test/integration/mcp-local-multi-workspace.test.ts).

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
availability (see `github_repository_create` in [GitHub tool semantics](github-tools.md)). Unauthorized repository operations fail with `REPOSITORY_OPERATION_NOT_AUTHORIZED`
identifying the missing capability. The broker and leak boundary are owned by
[`apps/runner/src/github-app-broker.ts`](../../apps/runner/src/github-app-broker.ts),
[`apps/runner/test/git-transfer-leak.test.ts`](../../apps/runner/test/git-transfer-leak.test.ts),
and
[`test/integration/git-transfer-helper.docker.test.ts`](../../test/integration/git-transfer-helper.docker.test.ts).
Live private-repository verification still requires owner-supplied credentials
and sanitized evidence.
