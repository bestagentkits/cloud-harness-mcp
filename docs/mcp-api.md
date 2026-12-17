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

### Tool profiles

`/mcp` (and the workspace-bound endpoint) accepts `?profile=core` or
`?profile=full`. `full`, the default when the parameter is absent, lists the
same tool set as before, and no parameter and `?profile=full` give identical
`tools/list` payloads, pinned going forward by
[`apps/api/test/mcp-tool-profiles.test.ts`](../apps/api/test/mcp-tool-profiles.test.ts).
The release that added profiles also changed that payload additively: on
`workspace_open`, `shell_open`, `sessions_open`, and `tasks_run` the
`idempotencyKey` became optional with a new description, `agent_spawn`'s
`profileId` became optional with a new description, and remote endpoints now
advertise the workflow prompts and three context resource templates
([below](#prompts-and-workspace-context-resources)).
`core` lists the curated `CORE_PROFILE_TOOL_NAMES` from
[`packages/contracts/src/tool-profiles.ts`](../packages/contracts/src/tool-profiles.ts)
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
   sign-in exists ([ADR 0008](adr/0008-agentkit-best-identity-kits-and-vault.md)).
   When the owner set launch defaults on a Project, `workspace_open({ projectId })`
   replaces all of the above with one call; see
   [Project launch defaults](#project-launch-defaults).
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
  [`packages/contracts/src/tool-schemas.ts`](../packages/contracts/src/tool-schemas.ts)),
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

## Project launch defaults

A Project can hold owner-set launch defaults, edited on the Dashboard project
page and never over MCP: the repository or multi-repository topology, a pinned
`environmentId`, the network profile, pinned skill sets and toolkits, the
capability preset, the default model profile, the ship recipe
(`verifyCommand`, `baseBranch`), task recipes and knowledge settings. The schema is
`ProjectDefaultsSchema` in
[`packages/contracts/src/project-defaults.ts`](../packages/contracts/src/project-defaults.ts);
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
[`packages/contracts/src/knowledge-schemas.ts`](../packages/contracts/src/knowledge-schemas.ts)).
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
[configuration](configuration.md#workspace-and-repository-policy)). Every URL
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
[`apps/runner/src/repos-finalize.ts`](../apps/runner/src/repos-finalize.ts) and
exercised by
[`apps/runner/test/repos-finalize.test.ts`](../apps/runner/test/repos-finalize.test.ts).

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
[security model](security-model.md#multi-repository-workspaces). Local stdio
mode rejects `repositoryId`, `scope: "all"`, and the repository tools. The schemas are owned by
[`packages/contracts/src/tool-schemas.ts`](../packages/contracts/src/tool-schemas.ts),
resolution and scoping by
[`apps/runner/src/workspace-repositories.ts`](../apps/runner/src/workspace-repositories.ts)
and [`apps/runner/src/workspace-service.ts`](../apps/runner/src/workspace-service.ts),
and the behaviour is exercised by
[`apps/runner/test/multi-repository-workspaces.test.ts`](../apps/runner/test/multi-repository-workspaces.test.ts),
[`apps/runner/test/dynamic-repositories.test.ts`](../apps/runner/test/dynamic-repositories.test.ts),
[`apps/runner/test/repository-targeted-features.test.ts`](../apps/runner/test/repository-targeted-features.test.ts),
and
[`packages/contracts/test/multi-repository-contracts.test.ts`](../packages/contracts/test/multi-repository-contracts.test.ts).
The design record is
[ADR 0009](adr/0009-multi-repository-workspaces.md).

## Coding-agent operations

The six `agent_*` tools run a bounded Pi coding session against an existing
workspace. An agent never gets network access: on a `network-none` workspace
its tools run in the executor, and on a `dependency-access` workspace they run
in a network-disabled sibling sandbox after a lockfile-only install (see
`dependencyBootstrap` below and
[ADR 0012](adr/0012-two-phase-dependency-bootstrap.md)). Their exact input limits and result shapes
are the executable `TOOL_SCHEMA_BY_NAME` and `Agent*DataSchema` definitions in
[`packages/contracts/src/tool-schemas.ts`](../packages/contracts/src/tool-schemas.ts)
and
[`packages/contracts/src/runner-api.ts`](../packages/contracts/src/runner-api.ts).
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
  ([security model](security-model.md#capability-presets-and-interactive-agents)).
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
  ([ADR 0011](adr/0011-full-autonomy-auto-merge.md)):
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
  [Models & Budgets](../docs-site/dashboard/models.md#spend-policies).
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
  [`packages/contracts/src/runner-api.ts`](../packages/contracts/src/runner-api.ts),
  owned by `classifyTerminalReason` in
  [`apps/runner/src/agent-manager.ts`](../apps/runner/src/agent-manager.ts)):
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
  [`apps/agent-runtime/src/session-policy.ts`](../apps/agent-runtime/src/session-policy.ts).
  The runner tells the agent a model window no larger than one request the
  gateway accepts: the gateway counts one input token per request byte, so the
  window's input share is the smaller of the profile's per-request input bound
  and the agent's `maxInputTokens`, divided by four bytes per token, plus an
  output cap no larger than `maxOutputTokens` or the profile's output bound. For
  a saved profile whose model the cached model catalog knows, the catalog's
  context window and output limit narrow it further, never widen it (owner:
  [`apps/runner/src/agent-model-window.ts`](../apps/runner/src/agent-model-window.ts)).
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
  approval; see [Owner approvals and waits](#owner-approvals-and-waits). `LIMIT_EXCEEDED` means a harness limit stopped the run, for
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
  mission ([ADR 0013](adr/0013-mission-fan-out-and-runner-verification.md)).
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
  [`packages/contracts/src/agent-missions-api.ts`](../packages/contracts/src/agent-missions-api.ts)).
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
  [`packages/contracts/src/mission-proxy-api.ts`](../packages/contracts/src/mission-proxy-api.ts));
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
  ([configuration](configuration.md)). A different failure or a successful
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
  agent's effect ledger ([ADR 0007](adr/0007-autonomous-pi-agents-and-missions.md)):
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
  [`packages/contracts/src/agent-checkpoints-api.ts`](../packages/contracts/src/agent-checkpoints-api.ts);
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
  [`apps/runner/src/agent-manager.ts`](../apps/runner/src/agent-manager.ts).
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
  [`packages/contracts/src/agent-events-api.ts`](../packages/contracts/src/agent-events-api.ts),
  backed by `AgentEventStore` in
  [`apps/runner/src/agent-event-store.ts`](../apps/runner/src/agent-event-store.ts)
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
[agent runtime limits and retention](configuration.md#agent-runtime-limits-and-retention)); the SQLite
schema and retention policy are owned by
[`apps/runner/src/state-store.ts`](../apps/runner/src/state-store.ts) and
[`apps/runner/src/agent-state-repository.ts`](../apps/runner/src/agent-state-repository.ts).

A runner restart never replays prompts, messages, model requests, or proxy
writes. Any active agent from a prior runner epoch is reconciled: its model
lease is revoked, its container is removed, and its status transitions to
`INTERRUPTED` with `outcomeUnknown: true`.

#### Canonical session and continuity claims

Every live `agent_status` and `agent_list` entry carries a `sessionId`
(`ses_` plus 24 hex characters) and a `continuity` object
([ADR 0017](adr/0017-agent-control-plane-sessions.md)). Both are additive:
`agentId` remains the key every tool, Dashboard URL and idempotency record
uses, and no tool accepts a `sessionId` yet.

- `sessionId` names the conversation. Every agent of one `continueFrom` chain
  reports the same value; an agent spawned without persistence, and a
  delegated child (`parentAgentId`), starts its own session. It is scoped to
  the owning principal, fixed at spawn, and kept when the workspace closes.
  It is `null` only for an agent with no stored session. That is an agent that,
  when state schema v21 first arrived, sat in a workspace that was no longer
  active and had no session row left, so its root was unknown even if it was
  its own. It is also an agent a v20 runner spawned after a rollback whose root
  the re-upgrade could not find.
- `continuity` states four separate claims, never one for another:
  `sessionPersisted` (the conversation log is stored), `sessionContinuable`
  (a new agent may continue it through `continueFrom`, which can still be
  refused, for example by a byte budget), `runResumable` (that
  continuation would also resume unfinished work) and `attemptRecoverable`
  (the interrupted attempt itself could be restored in place). No engine
  restores an attempt in place, so `attemptRecoverable` is always `false`; a
  restart still ends the attempt `INTERRUPTED`. The first three equal
  `session.persisted`, `session.continuable` and `run.resumable` and are
  `false` where those fields are absent.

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
  profile is refused with `INVALID_INPUT`. Any other spawn that omits
  `profileId` runs on the owner's
  [default model profile](#default-model-profile).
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
- A durable agent whose session an earlier durable engine release wrote
  (Pi Durable 1.3.0) is sealed: it reports `session.continuable: false` and
  `run.resumable: false`, and a `continueFrom` of it is `NOT_SUPPORTED`; start
  a new agent instead. Its store is kept until its workspace closes or
  retention purges it, so a runner rollback can still continue it
  ([operations](operations.md#durable-engine-upgrade-pi-durable-130-to-17-and-rollback)).
- Streamed progress (answer text and running tool output) is stored in
  batches, at most about 1 s after it was streamed, while tool calls, their
  results, and anything else that changes the session are stored before they
  take effect. After a runner or agent crash, `agent_logs` and the agent's
  events can therefore show up to about 1 s of streamed text or tool output
  that the stored session lacks, and a continuation may answer differently
  from what was already streamed.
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

#### Managed CLI engines (`runtime: "codex"`, `"claude-code"`)

`agent_spawn` also accepts `runtime: "codex"` and `runtime: "claude-code"`,
the official Codex CLI and Claude Code run as engines
([ADR 0015](adr/0015-managed-coding-cli-runtimes.md)). Each is off until the
operator enables it ([configuration](configuration.md#managed-agents)) and
builds the agent image with the pinned CLIs. The engines run one bounded,
noninteractive CLI turn per agent:

- The spawn is refused with `NOT_SUPPORTED` while the engine is off, while the
  agent image lacks the CLI, while the installed CLI version is outside the
  supported range of `apps/runner/managed-cli-runtimes.json`, and while the
  model profile uses an API the CLI cannot drive through the Model Gateway.
  Codex needs a profile on the Responses API and Claude Code one on the
  Anthropic Messages API (`apiMode: "messages"`, offered for the Anthropic and
  Custom providers). The Pi engines speak only the OpenAI APIs and refuse a
  Messages profile the same way. Nothing is created when a spawn is refused.
- Every engine, the Pi engines included, then passes the same conformance
  check: its declared action manifest must broker each granted
  `proxyOperations` entry and perform no native action the policy gate cannot
  decide. A spawn that fails it is refused with `NOT_SUPPORTED` and a message
  starting `RUNTIME_UNSUPPORTED:`. Every shipped engine brokers every proxy
  operation, so this refuses nothing today; it guards engines added later.
  The check runs before any native-login egress proxy, gateway sync or probe,
  so a refused spawn starts nothing. A probe that fails transiently (for
  example the container engine is briefly unreachable) refuses the spawn with
  a retryable `UNAVAILABLE` instead.
- The CLI reaches the model only through the Model Gateway under the agent's
  own lease, budget and profile (API-key mode); no provider key enters the
  agent container. It reaches the workspace only through the agent's
  `proxyOperations`, which are decided, executed and bounded as for Pi. The
  agent container has no workspace mount, and the CLI's own shell, file,
  browser and web tools are turned off by its flags. Its machine-readable
  events are translated inside the agent container into the same event,
  usage and terminal records as Pi, so `agent_status`, `agent_logs`,
  `agent_events` and `agent_wait` are unchanged; unknown CLI events are
  dropped, never forwarded.
- `agent_status` and `agent_list` add `runtime` for such an agent. It is
  never continuable: `continueFrom` of it is `NOT_SUPPORTED`, and
  `agent_message` steering and follow-ups are not delivered (the agent emits
  one notice saying so). `agent_cancel`, the deadline and the output limits end
  the CLI's whole process tree. A run interrupted by a runner restart ends
  `INTERRUPTED` and is never replayed.
- `accountConnectionId` (optional, no default) runs the agent on one of the
  caller's own native subscription logins instead of API-key mode. It is the
  owner opt-in exception in the
  [security model](security-model.md#native-subscription-login-the-second-owner-opt-in-credential-exception).
  The checks run in this order, and a refusal creates nothing (no row, lease,
  network or container):
  - `FEATURE_DISABLED` unless the instance enabled native login for that
    runtime ([configuration](configuration.md#managed-agents)).
  - `INVALID_INPUT` for a runtime that drives no managed CLI.
  - `NOT_FOUND` for another principal's connection.
  - `FORBIDDEN` for a revoked or disabled connection.
  - `AUTHORIZATION_REQUIRED` for a connection that is not signed in.
  - `DEPENDENCY_EGRESS_UNAVAILABLE` when the provider egress profile cannot be
    attested.

  The connection is checked again at launch, so a revocation in between fails
  the agent before it starts. Such an agent reaches only its provider's hosts
  and never the Model Gateway, so the gateway does not enforce its token and
  cost caps. It cannot spawn mission members. Omitting the field keeps API-key mode exactly
  as before. Each managed CLI run also records its CLI version, adapter
  revision, credential mode and opaque connection id runner-side.
  `agent_status` and `agent_list` report it as `runRecord` (`runtime`,
  `cliVersion`, `adapterRevision`, `credentialMode`, `accountConnectionId`):
  the account is the native login, or the account admission admitted for an
  API-key run, and `null` for a plain API-key run. It holds no path, key or
  login, and is absent for an agent without a record, such as a Pi agent.

  When the owner enabled runtime account admission, the field changes as
  described in [Runtime accounts and admission](#runtime-accounts-and-admission):
  it may also name an API-key account, and the native-login checks above run
  after the engine and model profile are admitted, inside the ordered account
  checks.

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

### Agent traces

When the operator sets `AGENT_TRACES_ENABLED=true`, every agent run also
writes one durable trace: an `agent_run` span, one span per model call and
tool call, `budget` spans (the cost reservation, the gateway lease issue, a
run limit that ended the run, and the settlement against the reservation),
and a `gateway` settlement span. The `hook` span kind is reserved: workspace
lifecycle hooks run only on commit, finalize, checkout, and workspace open,
and no operation an agent can reach runs one, so no agent run emits it. A spawn
refused by a spend policy creates no agent and therefore no trace. Four
read-only, idempotent tools
read them: `agent_traces_list`, `agent_trace_get`, `agent_trace_spans`, and
`agent_trace_export`. Input and result shapes are owned by
[`packages/contracts/src/agent-traces-api.ts`](../packages/contracts/src/agent-traces-api.ts);
storage, cursors, and retention by
[`apps/runner/src/agent-trace-store.ts`](../apps/runner/src/agent-trace-store.ts);
event-to-span mapping by
[`apps/runner/src/agent-trace-recorder.ts`](../apps/runner/src/agent-trace-recorder.ts).

- **Scope.** Reads are bound to the caller's principal and are independent of
  any workspace: a trace outlives its workspace until retention removes it.
  Another principal's trace is `NOT_FOUND`, indistinguishable from a missing
  one. With traces disabled every tool returns `FEATURE_DISABLED` (409).
- **Cursors.** List and span cursors are opaque `tc1.` tokens bound to the
  caller and the exact filter set; reusing one with other filters is
  `INVALID_INPUT`. The list is keyset-paged by start time and trace ID, so
  traces written during a walk never shift or duplicate a page. A cursor whose
  anchor trace was removed by retention or the per-principal quota fails with
  `TRACE_EXPIRED` (410) and `resumeAction: "restart_without_cursor"`; reading
  an expired trace directly is also `TRACE_EXPIRED`.
- **States.** A trace is `RUNNING` until the agent ends, then takes the
  agent's terminal state: `COMPLETED`, `FAILED`, `CANCELLED`, `TIMED_OUT`,
  `EXPIRED` (model lease expired), or `INCOMPLETE` (a runner restart ended the
  run; `INTERRUPTED` agents map to `FAILED` with `runtime_exited`). Spans the
  run never closed read `UNKNOWN`. Spans past the per-trace cap are dropped
  behind a single truncation marker with `truncated: true`.
- **Coverage.** `coverage` describes data completeness, not the outcome. It is
  `"partial"` when the run was interrupted by a runner restart, recording
  degraded, the span cap truncated the trace, a model call reported no usage,
  any span ended `UNKNOWN`, no gateway settlement arrived, or the settlement
  counted requests without usage; otherwise `"full"`. A failed or cancelled run
  whose every span closed with usage is `"full"`.
- **Tokens.** `tokens.prompt` is uncached input on every path; the whole prompt
  is `prompt + cacheRead + cacheWrite`. When no runtime usage was reported the
  totals fall back to the gateway settlement with its cached share removed;
  `reconciliation.gateway.promptTokens` keeps the gateway's own total.
- **Nulls and percentiles.** A figure that was not observed is `null`, never
  `0`. Model-call p50/p95 and time to first token are nearest-rank
  percentiles over spans that have the timestamps; with no samples they are
  `null`. Per-profile cohorts report percentiles only at 20 or more traces and
  `insufficient_sample` otherwise. The list `summary` is computed only for a
  first page (no `cursor`) unless `includeSummary: false`; otherwise it is
  `null`. Its `costMicros` is `null` when no trace in the window has a known
  cost.
- **Spans** are returned in recording order (span sequence), not start time.
- **Coding automations.** The trace of an agent a coding automation started
  carries the run's `workflowId` (filterable in `agent_traces_list`), and each
  brokered action adds an `action` span with its decision, reason code and
  receipt state; when the gate consulted the execution-risk advisor, a
  `decision` span under it names the Decision Plane id, the advisor's effect,
  risk and confidence. A held step that waits for the owner adds an `approval`
  span when it is requested and another when it is approved, denied or
  expires. The runner verifies, commits, pushes and opens the pull
  request after the agent ends, so those spans are appended to a trace that is
  already terminal; a finished trace's span list can still grow. The receipts
  themselves are on the Dashboard Automations run page, read through the
  runner's `workflow_get` newest first and keyset-paged by `actionsCursor`
  ([`packages/contracts/src/automations-api.ts`](../packages/contracts/src/automations-api.ts)).
- **Error classes.** A failed model call carries a bounded `errorClass`. A
  Model Gateway budget refusal is `budget`, recognised by the gateway's
  structured refusal code `budget_exceeded` (owned by
  [`apps/model-gateway/src/budget.ts`](../apps/model-gateway/src/budget.ts)),
  and, unless the run already recorded another limit, the run's
  `budget.limit` span with `limit: "model_budget"`. Provider throttling, including a provider quota
  429, stays `rate_limit`. A native login's exhausted subscription usage is
  recorded as `rate_limit` only on a model call that is still open. Claude Code
  reports it after closing its turn, so it usually adds no trace span; the
  run's `FAILED` reason carries it instead. Raise the agent's budget for the first; wait and
  retry for the second. A stream the gateway cuts off at the reserved output
  cap ends with an in-band SSE `error` event carrying `model_bound_exceeded`
  ([`apps/model-gateway/src/upstream.ts`](../apps/model-gateway/src/upstream.ts)),
  so the run ends `LIMIT_EXCEEDED` rather than as a dropped connection.
- **Reconciliation.** When the agent ends, model-call span sums are compared
  with the agent usage ledger. Tokens must match exactly; cost may differ by a
  tolerance of one micro-dollar per model-call span (per-call rounding). A
  mismatch is `unreconciled` with machine-readable reasons; the gateway
  settlement is reported alongside for comparison. Every tool result is
  validated against its strict result schema in the runner before it is
  returned; a result outside the contract fails closed as `INTERNAL_ERROR`.
- **Export.** `agent_trace_export` returns a bounded document in the result
  (`json`, `csv`, or `otlp-json`), with `truncated` when it hit its size
  bound. It is pull-only: the harness never pushes traces to a collector. The
  Dashboard serves the same export as a download.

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
- **Model options are not escalations.** Turning `thinkingLevel` or
  `imageInput` on or off raises no limit or price: thinking and image input
  are charged against the profile's unchanged token and cost limits, so an
  update that changes only them is allowed.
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
- **Default model profile.** <a id="default-model-profile"></a>The owner may
  name one active saved profile as the default for `agent_spawn` calls that
  omit `profileId`. It is set only on the Dashboard Models page (BFF
  `GET`/`PUT /api/v1/agent-model-default-profile`, generation-guarded, audited
  as `model_default_profile.set` or `model_default_profile.cleared` with the
  actor `dashboard`) and cleared when its profile is deleted, which is audited
  as `model_default_profile.cleared` in the same transaction;
  `model_profile_list` reports it read-only as `defaultProfileId`. With no
  default, or a default that is no longer active, such a spawn fails closed
  with `INVALID_INPUT` and `resumeAction: "dashboard:models"`, whose
  remediation points at `/dashboard/models` and suggests
  `model_profile_list`; it is never routed to another profile or a static
  profile.
- **Audit.** Saves and connection checks are audited with the actor `mcp`;
  reads are not audited. Audit details name the route, limits, and price
  source, never a key, price, or URL path.

`model_spend_summary` returns the same body as the Dashboard's spend route:
the UTC day and month windows (settled, reserved, and unreconciled estimates)
and the policies that bound them, optionally narrowed to one `period`.

### Runtime accounts

`runtime_account_list` (read-only, idempotent) lists the caller's runtime
account connections for the managed CLIs. It runs on the same control service
as the model tools above, and its strict result schema
(`RuntimeAccountListResultSchema` in
[`packages/contracts/src/runtime-accounts-api.ts`](../packages/contracts/src/runtime-accounts-api.ts))
is enforced before it returns. Each account has these fields:

- an opaque `connectionId`, which is what `agent_spawn.accountConnectionId`
  takes (an API-key account only with
  [account admission](#runtime-accounts-and-admission) on);
- `provider`, `runtimeKinds` and `authMode` (`api-key` or
  `native-subscription`);
- `credentialId`, the id of the stored key behind an API-key account, never
  the key itself;
- `status`, `grantRevision`, `lastVerifiedAt` and `displayLabel`.

`nativeSignIn` says, per CLI, whether native sign-in is `available`,
`disabled` on this instance or `unsupported` by the pinned CLI. Another
principal's accounts are never listed, and the result never names the owner.
Optional `runtime` filters by runtime kind.

`health` reports each listed account's upstream health for the caller (ADR
0016 section 5). It is tracked only while the owner enabled
[account admission](#runtime-accounts-and-admission); otherwise `tracking` is
`false` and `accounts` is empty, which means unknown, never healthy. Each entry
(`RuntimeAccountHealthViewSchema`) carries:

- `standing`: the account reason a new spawn on it would be refused with by
  its status, native sign-in flag, cooldown, provider circuit or a fresh
  exhausted quota window, `QUOTA_UNKNOWN` when nothing refuses it but no fresh
  window is known (admitted and labelled), or `null`. It is computed without a
  model, project, budget or reservation, so like the route preview it does not
  promise a later admission;
- `cooldownUntil` after a reported rate limit (backoff, not exhaustion);
- `circuit`: the caller's own provider circuit (per principal and provider,
  per account for a custom endpoint) with `state`, the recent `failures` and
  `openUntil`;
- `quota`: every stored window (`scope`, `model`, `windowType`,
  `windowSeconds`, `used`, `remaining`, `unit`, `resetAt`, `source`,
  `observedAt`, `freshness`, `confidence`, `exhausted`). Unknown numbers stay
  `null`. A native Claude Code login's exhausted-usage evidence is an
  `account` window from `cli-status` with `remaining: 0` and no `resetAt`.

The breaker's internal key and the run that last failed are never returned.
Account pools and gateway pre-commit failover attempts are not listed yet:
neither has a production producer
([#887](https://github.com/bestagentkits/cloud-harness-mcp/issues/887)).

No MCP tool creates, signs in, revokes or deletes an account. Those are owner
actions on the Dashboard Runtime accounts page
(`/dashboard/settings/runtime-accounts`), through the BFF routes listed in
the [parity matrix](dashboard-parity-matrix.md):

- An API-key account references a stored model credential of the same
  provider by id.
- Revoke and delete are fenced on `expectedGrantRevision`. A stale revision is
  `CONFLICT`.
- Revoking stops the agents running on the account.
- A native sign-in is a runner-side device-code flow. Only the verification
  URL and the one-time code reach the browser. The
  [security model](security-model.md#native-subscription-login-the-second-owner-opt-in-credential-exception)
  owns its isolation rules.

### Runtime accounts and admission

[ADR 0016](adr/0016-runtime-accounts-and-quota-aware-admission.md) defines
account connections, account pools, quota observations and admission
decisions. Their schemas live in
[`packages/contracts/src/runtime-accounts.ts`](../packages/contracts/src/runtime-accounts.ts).
The schemas carry no secret values; a connection only references a stored
credential by id. The account reason codes there are proposals to the run
lifecycle reason registry (#416), not a separate registry.

Account admission is off by default
(`AGENT_RUNTIME_ACCOUNT_ADMISSION_ENABLED`, see
[configuration](configuration.md#managed-agents)). Off, `agent_spawn` behaves
exactly as described above. On, a spawn that names `accountConnectionId` is
admitted by
[`apps/runner/src/runtime-account-admission.ts`](../apps/runner/src/runtime-account-admission.ts)
after the runtime registry admitted the engine and the model profile resolved,
and before anything is reserved. The checks run in the ADR's order and stop at
the first failure:

1. Principal and grant. The caller owns the connection, or holds a grant on
   it for the run's project, which the runner derives from the workspace's
   project binding. Anything else is `NOT_FOUND`, exactly like a missing
   connection.
2. Provider eligibility. A native login needs its runtime's native login flag.
3. Compatibility. The connection serves the runtime. An API-key account must
   be the stored credential the selected model profile pays with, because the
   Model Gateway pays with that credential. A grantee of an organization
   account is entitled but cannot be admitted yet and is refused with
   `GRANTEE_NOT_YET_SUPPORTED` (`NOT_SUPPORTED`). Two things are missing: the
   gateway cannot pay with a granted credential, and no shared project model
   puts a grantee's workspace in the account owner's project
   ([#868](https://github.com/bestagentkits/cloud-harness-mcp/issues/868)).
4. Budget. Spend and compute stay bounded by the spawn's own reservation; no
   separate budget decision exists yet.
5. Health and quota. A revoked or disabled connection is refused, one that is
   not signed in needs sign-in, and fresh documented quota evidence with
   nothing remaining refuses until its reset. Missing or stale quota never
   refuses: the admission is labelled quota-unknown. Upstream health comes
   from the model turns of runs already admitted on an account, as
   implemented in
   [`apps/runner/src/runtime-account-health.ts`](../apps/runner/src/runtime-account-health.ts).
   A reported rate limit puts that account in a short cooldown that grows
   with each consecutive one (`RATE_LIMITED`); it is backoff, never
   exhaustion. A provider circuit (`PROVIDER_UNAVAILABLE`) opens after the
   provider's own 5xx responses in several runs in a row, and only for the
   principal whose runs reported them, on that principal's accounts of the
   provider; a `custom` endpoint's circuit is per account. A success closes
   only that principal's circuit. When the open window ends, admissions
   resume and the next such error reopens it. One run's own retries count
   once. Only a provider 5xx status the Model Gateway itself received on
   the run's lease counts. The runner reads it from the gateway after a
   failed turn, so an error class matched from text, a status the agent
   claims and the gateway's own 502 or 503 never count. A run that does not
   go through the gateway, such as a native-login run, has no such status
   and never opens the circuit. Local cancellation, the harness's own
   budget, invalid requests, network errors and timeouts, adapter faults and
   sign-in or lease refusals never change health. These signals are
   reported by the agent container, so the
   [security model](security-model.md#runtime-account-health-signals)
   limits their effect to the principal's own spawns. Quota evidence is kept per
   window, such as a five-hour and a weekly one, and an exhausted window
   refuses until its reset or until the evidence goes stale, even while
   another window has room. A model-scoped window refuses only that model. Health only gates new admissions; it never stops a run
   that was already admitted. No provider quota interface is polled, so
   quota stays unknown unless a documented source reports it. The one such
   source is Claude Code's documented `rate_limit_event`. On a native
   subscription login, a `credits_required` rejection means the plan's
   included usage is spent. It is stored as exhausted account quota with no
   reset time, because the event's reset field has no documented unit. It
   refuses new spawns on that same login with `QUOTA_EXHAUSTED` until the
   evidence goes stale, and a later successful turn on the login clears it.
   Any other rejection is a rate limit. The run that hit the limit ends
   `FAILED` with a fixed reason saying the included usage is exhausted. A
   native login is never failed over or continued on another account. Codex
   documents no such event, so exhaustion on a Codex login is not
   classified. API-key and organization accounts ignore the signal.

A refusal creates nothing. Its error message starts with the account reason:
`REVOKED` (`FORBIDDEN`), `AUTH_REQUIRED` (`AUTHORIZATION_REQUIRED`),
`PROVIDER_UNAVAILABLE` (`FEATURE_DISABLED` when the auth mode is not enabled,
`UNAVAILABLE` and retryable when the provider's circuit is open),
`REQUEST_INVALID` (`INVALID_INPUT`), `QUOTA_EXHAUSTED` (`LIMIT_EXCEEDED`) or
`RATE_LIMITED` (`UNAVAILABLE`, retryable), or `GRANTEE_NOT_YET_SUPPORTED`
(`NOT_SUPPORTED`).
The spawn reservation re-evaluates the caller's entitlement in the same
transaction that takes the run's lease: ownership or the project grant, the
status, and the credential matched. A lost entitlement is refused with its
reason. A grant revision moved by an unrelated change is not a refusal; the
current revision is pinned. A change only a fresh evaluation can decide, such
as a re-pointed credential or a changed pool, is a retryable `CONFLICT`. A
refusal leaves no row or lease. The account is checked again at launch. Each
admitted run pins its connection, grant revision and project runner-side.
Revoking the connection ends every run admitted on it, also after the owner
turned admission off. Revoking a member's project grant would end only that
member's runs in that project, but no grantee run can be admitted yet. None of this is
part of a tool result yet. Pools and the read-only route preview exist
runner-side, but no tool or model profile selects a pool yet.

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

## MCP Apps: workspace explorer

The remote Streamable HTTP endpoints (`/mcp` and `/mcp/workspaces/<workspaceId>`)
serve one [MCP Apps](https://github.com/modelcontextprotocol/ext-apps) view
(`io.modelcontextprotocol/ui`): a read-only inline explorer for one workspace's
files, Git changes, and managed tasks. Hosts that render MCP Apps (ChatGPT and
Claude, among others) show it inline; every other client gets the same
workspace summary as text and `structuredContent`. Local stdio mode and
`/mcp-gateway` serve neither the view nor its tool, and the gateway's five
meta-tools never proxy or render a downstream app.

Decisions that are easy to misread:

- **One render tool.** `workspace_show_ui` (read-only, idempotent, closed
  world) is the only tool whose `_meta.ui.resourceUri` names the view. It takes
  an optional `workspaceId`, an optional `repositoryId`, and an initial `view`
  (`files`, `git`, or `tasks`), and answers through the ordinary
  `workspace_status` operation, so a missing, foreign, closed, or expired
  workspace is refused exactly as `workspace_status` refuses it. Without a
  `workspaceId` it shows the endpoint's bound workspace on
  `/mcp/workspaces/<workspaceId>` and the active workspace on `/mcp`. Its
  result is the authorized `workspaceId`, the view, the requested
  `repositoryId` if any, and a fixed subset of the workspace record (status,
  ref, credential-free repository URL, network profile, lease times and
  warnings, and for a multi-repository workspace `primaryRepositoryId` and each
  repository's id, alias, ref, access, primary flag, and path). The workspace tools in `TOOL_SPECS` and their schemas are
  unchanged; the render tool is listed separately (`APP_TOOL_SPECS`) and pinned
  in the catalogue fixture.
- **Resource.** `ui://cloud-harness/workspace-explorer-v1.html`, MIME type
  `text/html;profile=mcp-app`, listed by `resources/list` and returned by
  `resources/read` without reaching the runner. It is one self-contained HTML
  document bundled with the server: inline script and styles, no remote asset,
  and empty `_meta.ui.csp` allowlists, so the host's restrictive default
  applies and the view has no network access of its own. That host-enforced
  policy is the view's CSP boundary: the document declares no Content Security
  Policy of its own, because hosts inject their own bridge scripts into it and
  a hash-pinned `script-src` would block them. A build-time check refuses a
  bundled script containing `</` or `<!--`, so nothing can break out of the
  inline script element. A breaking change
  publishes a new versioned URI rather than changing this one. On the remote
  endpoints the Skills extension owns the resource methods, so the view is
  listed and read ahead of skill URIs there; `resources/list` therefore lists
  this view and no skills.
- **Reads go through existing tools.** The view holds no token, credential, or
  signed URL. It asks the host to call `workspace_status`, `files_list`,
  `files_read`, `git_status`, `git_diff`, `tasks_list`, `tasks_status`, and
  `tasks_graph` (`WORKSPACE_EXPLORER_ALLOWED_TOOLS`) over the MCP Apps
  `postMessage` bridge, and nothing else: no execution, write, delete, Git
  transfer, lifecycle, or gateway call. Each call is an ordinary `tools/call`
  that names the rendered workspace explicitly and that the server authorizes
  against the session principal, exactly like a model's call, so a selection in
  the view is a hint, never a grant. The endpoint binding of
  `/mcp/workspaces/<workspaceId>` scopes only the Skills extension; it does not
  restrict these calls, which can reach any workspace the principal owns, as
  the model's own calls can. The allowlist is a property of the shipped view;
  the server's per-call authorization stays the boundary. `workspace_status`
  backs the view's **Refresh status** action, which rereads the header, the
  lease state, and the repository list.
- **Multi-repository workspaces.** The view lists the workspace's repositories
  and reads one at a time: `files_list`, `files_read`, `git_status`, and
  `git_diff` carry the selected `repositoryId` (the requested one, otherwise
  the primary repository), so the Files tab browses that checkout and the Git
  tab shows its status and diff, as [multi-repository
  workspaces](#multi-repository-workspaces) require. Task reads are
  workspace-wide and carry none. The render tool checks only the selector's
  shape; the runner validates it on every read, so an unknown repository shows
  the runner's `INVALID_INPUT` refusal in the panel. A single-repository
  workspace sends no selector unless one was requested.
- **Bounds.** The view requests paged reads and keeps a bounded amount in
  memory (`WORKSPACE_EXPLORER_LIMITS`): directory pages of 200 entries up to
  2,000, at most 2,000 listed changed paths, file and diff pages of 64 KiB up to 256 KiB of file preview and 512 KiB
  of diff text, at most 4,000 rendered diff lines, and 256 KiB of task output.
  A binary file's preview is withheld. Beyond a bound it says so and points to
  the tool that pages further.
- **Untrusted content.** File contents, names, diffs, task output, and server
  messages are rendered only as text nodes from a fixed element and attribute
  allowlist; the view never assigns markup, evaluates code, or follows links
  from content. It accepts bridge messages only from its host window. Git
  status paths that Git C-quotes are decoded before display; a path whose bytes
  are not valid UTF-8 is shown with replacement characters and cannot be
  opened, and an untracked path opens in the file preview, since Git has no
  diff for it.
- **States.** Connecting, waiting for the tool result, no MCP Apps host,
  expired lease, closed, unavailable, not found, and access denied are explicit
  views. A read that reports `EXPIRED` or a denial mid-session switches the
  whole view to that state; other read errors stay in their panel.

Executable owners:
[`packages/contracts/src/mcp-apps.ts`](../packages/contracts/src/mcp-apps.ts),
[`apps/api/src/mcp-apps/`](../apps/api/src/mcp-apps/),
and
[`apps/api/test/mcp-apps-workspace-explorer.test.ts`](../apps/api/test/mcp-apps-workspace-explorer.test.ts).

## Prompts and workspace context resources

The remote server offers four MCP prompts, defined with their argument
schemas in
[`packages/contracts/src/mcp-prompts.ts`](../packages/contracts/src/mcp-prompts.ts):
`fix-issue` (`repositoryUrl`, `issue`, optional `ref`), `review-pr`
(`repositoryUrl`, `pullRequest`, optional `focus`), `ship-feature`
(`repositoryUrl`, `feature`, optional `ref`), and `multi-repo-change`
(`repositories`, two to ten HTTPS URLs, and `change`). A prompt returns fixed
workflow text around its validated arguments; it calls no tool, and malformed
arguments (a credential-bearing or non-HTTPS URL, a non-numeric issue, an
unknown argument) are refused. Prompts are listed under both tool profiles on
the remote endpoints. Local stdio and local HTTP servers do not advertise them,
because every prompt starts with `workspace_open`, which local mode refuses.

Three read-only resource templates expose workspace context without a tool
call:

| URI | Content |
| --- | --- |
| `cloudharness://workspaces/{workspaceId}/summary` | Lifecycle state, repository, ref, network profile, lease, and checkouts |
| `cloudharness://workspaces/{workspaceId}/git-status` | Branch, change counts, up to 200 changed paths, and staged and unstaged diff sizes of the primary repository |
| `cloudharness://workspaces/{workspaceId}/agents` | Up to 25 agents with ID, parent, profile, status, timestamps, and `terminalReasonCode` |

Each body is JSON (`application/json`), bounded by `CONTEXT_RESOURCE_LIMITS`,
and built from an allowlist of fields of `workspace_status`, `git_status`,
`git_diff`, and `agent_list`, read through the session's own principal-bound
runner call ([`apps/api/src/mcp-context-resources.ts`](../apps/api/src/mcp-context-resources.ts)).
Every read checks the workspace first: a workspace the principal does not
own, an unknown one, and an unauthenticated session all answer the JSON-RPC
error `Resource not found` without further reads, and a malformed URI answers
`Invalid resource URI`. The templates are listed by `resources/templates/list`
on the servers that serve resources (the remote endpoints), next to the MCP
App `ui://` views in `resources/list`; local stdio mode advertises no
resources.

## Owner approvals and waits

Every decision that waits on the owner appears in one principal-scoped
approval feed: privilege grants, package plans, agent action approvals,
owner-activation requests (a model profile, automation rule or task recipe an
MCP client saved disabled), and broken authorizations to reconnect. The feed is
read from each source at request time; nothing is mirrored. Item ids, kinds
and states are owned by
[`packages/contracts/src/approvals-api.ts`](../packages/contracts/src/approvals-api.ts).

- **Only the owner decides, on the Dashboard.** No MCP tool approves or denies
  an item, and an agent cannot either. A decision goes through the Dashboard's
  session-bound BFF and names the digest the owner was shown; a changed digest
  is `APPROVAL_STALE`. Activation and reauthorization items are settled by
  enabling or reconnecting their subject on its settings page, which marks
  them `RESOLVED`. States are `PENDING`, then `APPROVED`, `DENIED`,
  `EXPIRED`, `CONSUMED` (an approval whose single use was spent) or
  `RESOLVED`.
- **A refused agent tool call says what to do instead.** When the broker
  refuses a preset agent's tool call, the refusal carries `alternativeHint`
  (`AlternativeHintSchema` in
  [`packages/contracts/src/coding-actions.ts`](../packages/contracts/src/coding-actions.ts)):
  `use_argv` (run plain tokens on `exec_run`), `use_recipe`,
  `use_package_plan` (`packages_plan`), `request_privilege`,
  `wait_for_approval` (with the `approvalId` and `/dashboard/approvals`), or
  `not_available`. The server picks the code from the gate's reason code; the
  summary is fixed text that never echoes the call, and a `DENY` is always
  `not_available`.
- **A held call parks the agent.** With `AGENT_APPROVALS_ENABLED`, a call the
  policy holds for approval opens one PENDING agent approval (an identical call
  reuses it while it is pending). A top-level agent then parks: `agent_status`
  reports `WAITING_FOR_HUMAN` with `pendingApprovalId`, and its container and
  model lease are released while the workspace stays. An approve starts one
  continuation that retries the held call; the parked agent then reports
  `CONTINUED` with `continuedBy` naming the continuation. A deny, expiry or
  stale payload ends it `FAILED` with `terminalReasonCode` `APPROVAL_DENIED`,
  `APPROVAL_EXPIRED` or `APPROVAL_STALE`. Sub-agents, agents without a recorded
  session, agents with too little time left, and every agent while
  `AGENT_APPROVAL_PARK_ENABLED=false` are not parked: they get the refusal and
  retry the identical call once the owner decided
  ([ADR 0013](adr/0013-agent-approval-park-and-resume.md)).
- **A held file edit is deferred instead.** While `AGENT_APPROVALS_ENABLED`
  and `AGENT_APPROVAL_DEFER_ENABLED` are on, a `files_write`,
  `files_write_batch` or `files_apply_patch` call of a preset agent that does
  not ship (no `ship` or `remediate`; those park per call as above) and that the
  policy holds for approval is staged for a review bundle and refused with
  `ACTION_DEFERRED` (`data.deferred: true`, the staged `entries` with their
  content hashes, and `bundleEntryCount`). Nothing is written to the checkout
  and the agent is not parked; it continues and does not see the edit on disk.
  A conflicting `expectedSha256` or an ambiguous patch against what the agent
  already staged, or another call staging the same path at the same time,
  returns `CONFLICT`. When the agent succeeds, its interactive
  run waits as `WAITING_FOR_HUMAN` for one bundle approval, decided only on the
  Dashboard. Approve applies the staged bytes once; deny, expiry or drift fail
  the run with `APPROVAL_DENIED`, `APPROVAL_EXPIRED` or `APPROVAL_STALE`, and
  approvals turned off before the apply with `APPROVALS_DISABLED`. A bundle
  the runner could not ask for fails it with `BUNDLE_REQUEST_FAILED`; one
  that could not be written fails it with `BUNDLE_APPLY_FAILED`, or with
  `EFFECT_UNKNOWN` when the last attempt's write may or may not have landed
  ([ADR 0014](adr/0014-review-bundles-defer-to-finalize.md)).
- **`operation_wait` names exactly one target.** `operationId` waits for an
  operation to finish, `approvalId` waits until the approval leaves `PENDING`,
  and `agentId` waits until the agent is terminal or parked on an approval,
  following continuations (`followed` lists the agents it passed through, and
  `agentId` in the result is the one it ended on). A parked agent returns
  `ok: true` with `status: "WAITING_FOR_HUMAN"`, `terminal: false`, the
  `approvalId` and the Dashboard link; wait on that approval next, then on the
  agent again. A wait that runs out returns `TIMEOUT` with the latest view and
  a remediation to wait again; it never retries the action. `missionId` is
  accepted by the schema and answered `NOT_SUPPORTED`. `operation_wait` only
  observes: it never decides, extends or cancels anything.
- **Events replace polling.** Subscribe to `cloudharness.approval.requested`
  and `cloudharness.approval.decided` ([MCP Events](#mcp-events-webhook-delivery))
  instead of polling the feed.

Tests:
[`apps/runner/test/approval-feed.test.ts`](../apps/runner/test/approval-feed.test.ts),
[`apps/runner/test/agent-approval-park.test.ts`](../apps/runner/test/agent-approval-park.test.ts)
and
[`apps/api/test/dashboard-approvals-router.test.ts`](../apps/api/test/dashboard-approvals-router.test.ts).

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
- **Terminal-state events.** `cloudharness.task.completed`,
  `cloudharness.task.failed`, `cloudharness.agent.settled`,
  `cloudharness.agent.failed`, and the webhook-automation pair
  `cloudharness.automation.completed` / `cloudharness.automation.failed`
  ([security model](security-model.md#webhook-automation-ingress)). Their
  filter arguments, payload schemas, and the
  status sets each one covers are owned by `MCP_EVENT_DEFINITIONS` and are
  returned verbatim by `events/list`. A task event fires once, on the task's
  first transition into a terminal status, including a task the runner marks
  `RUNNER_RESTARTED` after a restart. `agent.settled` means the agent reached
  its terminal `SUCCEEDED` record and released its runtime; a turn ending is
  never settlement. An automation event is recorded in the same transaction as
  the workflow's terminal transition, so a completed event can precede the
  optional GitHub comment. A coding automation completes only once its pull
  request is open; a refused, unverified or unreadable step fails it with its
  code (for example `ACTION_DENIED:<reason>`, `CODING_VERIFY_FAILED` or
  `EFFECT_UNKNOWN`), and the run page lists every action receipt.
- **Notification event.** `cloudharness.notification.created` fires when a
  notification enters the principal's inbox (see
  [notification inbox](#notification-inbox)), with an optional `kind` filter.
  Its payload is the notification id, kind, subject type and id, a bounded,
  redacted title, a relative Dashboard link, the optional related `links`
  described under [notification inbox](#notification-inbox), and the creation
  time. It is
  feature-flagged: it fires only while the operator sets
  `NOTIFICATIONS_ENABLED=true` and the principal's MCP Events preference for
  that kind is on. Turning the flag off (the rollback) stops new events;
  existing subscriptions stay listed and simply receive nothing.
- **Approval events.** `cloudharness.approval.requested` fires when a
  decision starts waiting on the owner (a privilege grant, a package plan, an
  agent action, an activation request or a broken authorization), and
  `cloudharness.approval.decided` fires once when it leaves `PENDING`
  (`APPROVED`, `DENIED`, `EXPIRED`, `CONSUMED`, or `RESOLVED`). Both take
  optional `kind` and `workspaceId` filters and carry the approval id, kind,
  subject type and id, workspace id, a relative Dashboard link, the state and
  the time. They are recorded with the transition, so a subscriber can stop
  polling and call `operation_wait({approvalId})` or `agent_status` after the
  event; see [Owner approvals and waits](#owner-approvals-and-waits).
- **Payloads only grow.** An event payload may gain optional fields in a later
  release without a new event name, so a consumer must ignore fields it does
  not know rather than reject the payload. The optional `links` object of
  `cloudharness.notification.created` is such an addition.
- **Payloads are notifications, not results.** They carry identifiers, status,
  exit or error codes, and timestamps only, never command text, output,
  prompts, or messages. Read the result with `tasks_status` or `agent_status`
  after the event arrives, or, for an automation whose workspace is already
  closed, on the Dashboard Automations run page.
- **Owner scoping.** Subscriptions belong to the authenticated principal, and
  a `workspaceId`, `taskId`, or `agentId` filter must name something that
  principal owns. Automation `ruleId` and `workflowId` filters are not
  existence-checked; they only narrow the principal's own events. An unauthenticated request is refused before reaching the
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

### Notification inbox

When the operator sets `NOTIFICATIONS_ENABLED=true`, terminal automation runs
and terminal top-level agents (not child agents, and not agents an automation
started, which notify through their workflow) each write one notification to
the owner's inbox in the same savepoint as the transition. With
`AGENT_APPROVALS_ENABLED=true`, a coding run that starts waiting for an owner
approval writes `workflow.waiting_for_human`, and the approval's decision or
expiry writes `approval.decided`. A notification is deduplicated per principal, subject, and
transition, so a replayed transition never notifies twice.

The `link` of an automation notification is always its Dashboard run page. An
automation's terminal notification may add a `links` object with only the
entries the run has: `source`, the issue or pull request page that started it;
`trace`, the Dashboard page of its agent's trace; and `pullRequest`, the pull
request a coding run opened. `source` is linked only for GitHub, Linear and
Jira, whose normalizers pin the URL's host; a custom webhook's URL is never
linked. `pullRequest` is linked only when the URL the runner received from
GitHub is exactly that number's page in the rule's repository. Every external
link must be a canonical `https` URL with no user info, query or fragment, so a
link never carries a credential or points at a host the sender chose; the
field is absent when there is nothing to add.

The inbox copy is
always recorded; the owner chooses per kind whether it is also delivered as the
`cloudharness.notification.created` MCP event and whether the GitHub column
mirrors the automation's own result comment. The harness adds no new egress:
the MCP Events channel rides the existing webhook delivery, and the GitHub
column reports the state of the comment the automation already posts.

Each channel keeps its own delivery state (`PENDING`, `CLAIMED`, `DELIVERED`,
`FAILED`, `REVOKED`) and last error class, visible on the Dashboard Inbox.
Delivery is leased and compare-and-set, so a restarted runner or a second
dispatcher delivers once; retries back off up to a bounded attempt count, and
a lease lost to a stopped dispatcher counts as a failed attempt (`lease_lost`)
with the same backoff and cap; and turning a channel off stops its pending
deliveries, including the not yet sent webhook deliveries of the
`cloudharness.notification.created` event. A delivery still open after twice
the retention window is failed as `expired` and purged. Mark-all requires the
`readThrough` insertion watermark of an inbox list, so a notification written
after the owner loaded the inbox stays unread whatever its transition time.
Notification work never
relaunches an agent or repeats a transition. The inbox is read and marked only
by its owner, through the Dashboard (`/dashboard/api/v1/inbox`,
`/dashboard/api/v1/notification-preferences`); there is no MCP tool for it.

Executable owners:
[`packages/contracts/src/notifications-api.ts`](../packages/contracts/src/notifications-api.ts),
[`apps/runner/src/notifications/`](../apps/runner/src/notifications/),
[`apps/api/src/dashboard-inbox-router.ts`](../apps/api/src/dashboard-inbox-router.ts),
and the failure-injection suite
[`test/integration/notifications-failure-injection.test.ts`](../test/integration/notifications-failure-injection.test.ts).

## Automation management tools

The remote Streamable HTTP endpoints (`/mcp`, `/mcp/workspaces/<workspaceId>`,
and the managed API-key lane) list six tools beside the workspace tools for
owner management of [webhook automations](security-model.md#webhook-automation-ingress):
`automation_rules_list`, `automation_rule_create`, `automation_rule_disable`,
`automation_runs_list`, `automation_run_get`, and `automation_run_cancel`. Local
stdio and local HTTP backends do not list them. Their names, inputs,
annotations, and required scopes are owned by `AUTOMATION_TOOL_SPECS` in
[`packages/contracts/src/automation-tool-schemas.ts`](../packages/contracts/src/automation-tool-schemas.ts);
the result shaping and error mapping by
[`apps/api/src/automations/automation-tools.ts`](../apps/api/src/automations/automation-tools.ts).

Decisions that are easy to misread:

- **One channel operation per tool, never ingest.** Each tool calls exactly one
  owner-scoped operation of the runner's automations channel with the session
  principal; no input names an owner, and `webhook_ingest` is not reachable.
  The public webhook ingress, in turn, never reaches these operations.
- **Scopes come from the session.** Read tools need `workspace:read` and
  mutating tools `workspace:write`, checked against the authenticated
  session's scopes before the runner is called; a missing scope is `FORBIDDEN`.
  Every current authentication lane grants both (`apps/api/src/auth.ts`), so
  the check matters for any narrower credential added later. Another
  principal's rule or run is `NOT_FOUND`.
- **Created rules are disabled.** `automation_rule_create` always saves the rule
  disabled whatever the input, so a model can draft a rule but only the owner,
  on the Dashboard, can let deliveries start runs. There is no MCP tool to
  enable a rule, delete one, or touch connections, secrets, or outbound
  credentials.
- **Disable is generation-fenced.** `automation_rule_disable` needs the
  `expectedGeneration` from `automation_rules_list`; a moved generation is
  `CONFLICT`, and disabling an already disabled rule still bumps it. Queued runs
  of the rule are cancelled before they start.
- **Run states.** A run moves `QUEUED` → `STARTING` → `RUNNING` and ends
  `COMPLETED`, `FAILED`, `CANCELLED`, or `EXPIRED`. A coding run can also wait
  in `WAITING_FOR_HUMAN` while a step its execution policy holds waits for the
  owner's decision on the Dashboard; approving returns it to `RUNNING`, and a
  denial, an expiry, or a lost workspace fails it. No tool decides an approval.
  The state set is owned by `AutomationWorkflowStateSchema` in
  [`packages/contracts/src/automations-api.ts`](../packages/contracts/src/automations-api.ts).
- **Cancel is idempotent.** Cancelling a finished run returns it unchanged. A
  queued, starting, running, or waiting run can be cancelled; cancelling a
  waiting run expires its approval. A running run's cancellation is published
  to its source like any other end.
- **Off means `UNAVAILABLE`.** With `AUTOMATIONS_ENABLED` off the tools stay
  listed and answer `UNAVAILABLE`, so a client's tool list does not change with
  the flag.
- **Bounded lists.** List results stop at the requested limit or the serialized
  size bound in `AUTOMATION_TOOL_LIMITS` and set `truncated` when items were
  dropped. `automation_run_get` returns the agent answer as bounded, untrusted
  model output.

Tests:
[`apps/api/test/mcp-automation-tools.test.ts`](../apps/api/test/mcp-automation-tools.test.ts)
and
[`packages/contracts/test/automation-tool-contract.test.ts`](../packages/contracts/test/automation-tool-contract.test.ts).

## Error remediation

A failed result may carry `error.remediation` (`ToolRemediationSchema` in
[`packages/contracts/src/mcp-results.ts`](../packages/contracts/src/mcp-results.ts)):
a `kind` (`owner_approval`, `refresh_and_retry`, `reduce_request`,
`authorize`, `configure`, `wait_for_operation`, or `wait_for_approval`), a
fixed `summary`, and optionally a `suggestedCall` (a tool name with
schema-checked arguments such as the call's own `workspaceId` or
`operationId`), `waitOperationId`, `waitApprovalId`, and a
relative `dashboardUrl` from `REMEDIATION_DASHBOARD_PATHS`. The mapping from
error code and tool is owned by
[`apps/api/src/mcp-remediation.ts`](../apps/api/src/mcp-remediation.ts) and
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
from the runner, [`runnerFailure`](../apps/api/src/runner-client.ts) types the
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
    [operations](operations.md#measuring-repository-context-read-latency).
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
    [`apps/runner/src/workspace-service.ts`](../apps/runner/src/workspace-service.ts)
    and the bounds in
    [`packages/contracts/src/workspace-lifecycle.ts`](../packages/contracts/src/workspace-lifecycle.ts).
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
    [`apps/runner/src/workspace-service.ts`](../apps/runner/src/workspace-service.ts).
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
    [`apps/runner/src/workspace-checkpoint.ts`](../apps/runner/src/workspace-checkpoint.ts)
    and `workspaceCheckpoint` in
    [`worker/harness-worker.mjs`](../worker/harness-worker.mjs).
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
  (`agentId`); see [Owner approvals and waits](#owner-approvals-and-waits).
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
