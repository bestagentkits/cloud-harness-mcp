# Tool, secret and storage security

Part of the [security model](../security-model.md).

## Three-zone storage and toolchain isolation

Executors operate across three partitioned storage zones:

1. **Zone A (Secrets & Session Config)**: `/tmp/cloud-harness-home` backed by RAM tmpfs (`128MB`), containing ephemeral configurations, temporary tokens, and tool cache metadata. Destroyed on container exit and cannot be committed into Git.
2. **Zone B (User-Space Toolchains & Caches)**: `/opt/user-tools` and `/var/cache/harness` mounted from runner-managed job paths with UID `10001:10001` ownership and mode `0755`. Accommodates global user-space toolchain installations (`npm -g`, `bun`, `uv`, `pnpm`, `wrangler`) without requiring root.
3. **Zone C (Git Repository)**: `/workspace` containing the clean repository working tree.

Workspace disk usage metering calculates the combined footprint of all three persistent zones against `maxWorkspaceBytes`.

## Skill tiers and execution isolation

Skills are resolved across four deterministic precedence tiers (`built-in > owner > workspace > repository`):

1. **Built-in & Owner Tiers (`/opt/cloud-harness/skills:ro`, `/opt/cloud-harness/owner-skills:ro`)**: Mounted read-only (`:ro`) at the container boundary. Because they reside on immutable host mounts, processes within the executor (including any process running as UID 10001) cannot modify these skill files.
2. **Workspace & Repository Tiers (`/workspace/.cloud-harness/skills`, `/workspace/.agents/skills`)**: Reside on the mutable working tree volume. Execution creates an isolated snapshot under `/tmp/cloud-harness-exec/<runId>` and validates the full-tree bundle digest and script SHA before invocation to prevent unintentional concurrent filesystem race conditions. Within the single-tenant container boundary, all processes share UID 10001; users requiring kernel-enforced mount immutability should install skills into the `owner` scope. A skill revision that carries instructions but no scripts is refused with `NO_EXECUTABLE_ASSETS` rather than a generic miss, because the revision exists and simply has nothing to run. Where those bytes execute is a deliberate choice, not an accident: the script runs in a disposable helper container launched through `runPrivilegedEphemeralExec`, which is gated on an owner privilege grant. The grant binds every input that reaches the helper container: the skill name, script, and expected digest, plus the provenance `source`, a non-default `timeoutMs`, and the script `args` whenever the caller supplies them, so the owner approves exactly the run that will execute and a retry with different arguments, source, or timeout is refused with `FORBIDDEN` without consuming the grant (`skillRunGrantDescriptor` in `apps/runner/src/workspace-service.ts` owns the descriptor). Without a grant the runner returns `PRIVILEGE_APPROVAL_REQUIRED` naming the grant it needs, and it never falls back to running the script locally, so a caller cannot read a stronger isolation guarantee into the result than the run actually had. The response reports `executionMode: 'helper-container'`. The helper container reuses the worker's one-shot entry point, so the isolated snapshot, the full-tree bundle digest, and the script SHA checks described here still happen before the script is invoked; only the process that finally runs it moves into a container of its own.

## Skills served over MCP

The [Skills over MCP extension](../mcp-api/skills-apps-and-prompts.md#skills-over-mcp-extension) is a
read-only distribution channel, not an execution or approval path:

- **Owner scoping.** The API forwards only the authenticated principal, and the
  runner reads owner skills through a store query scoped to that principal, so
  another principal's library is never a candidate. Unauthenticated requests
  are refused before reaching the runner. Built-in skills are served to every
  authenticated principal, as they are mounted into every executor.
- **Workspace binding.** Workspace and repository skills are served only on
  the workspace-bound endpoint, and only from the one workspace it names. The
  runner re-authorizes that workspace on every call by an owner-scoped lookup
  of its explicit id, never the caller's implicit "active" workspace, and
  requires it to be `ACTIVE` with an unexpired lease. Missing, foreign, and
  ended workspaces get one identical error, so the endpoint does not reveal
  whether another principal's workspace exists, and access stops on the next
  call after a close or expiry; a call already in progress is not interrupted.
  A URI naming another workspace is refused.
- **Repository-controlled bytes.** Workspace and repository skills are read
  from a checkout the executor can rewrite at any moment, so they are treated
  as hostile input: a skill root or skill reached through a symlink is
  ignored, and every directory and file is opened without following a final
  link and then checked, through the kernel's record of the open descriptor
  (`/proc/self/fd`), to be exactly its canonical path inside the checkout, so
  a parent directory swapped for a link during the walk cannot redirect a
  read; directory entries are read through the verified descriptor. Where that
  check is unavailable these tiers serve nothing. A skill is keyed by its
  directory name, which must match its frontmatter `name`, only the first 60
  directories of each root are considered, only a bounded head of each
  `SKILL.md` is parsed, and the same file-count, size, depth, and URI bounds
  apply. These manifests are never cached, and a read whose bytes differ from
  a manifest built in the same call is refused as stale instead of answered.
- **Untrusted content.** Served frontmatter and files are passed through
  verbatim. Owner and imported skills are owner- or third-party-authored text,
  and repository skills are whatever the checked-out repository contains, so
  hosts and agents must treat them as untrusted input. Digests prove
  consistency with the manifest, not trust in the content.
- **Verified reads.** Manifests are hashed from the bytes on disk on every
  call, files are opened without following symlinks, and a read whose bytes no
  longer match the manifest fails instead of returning them. A skill containing
  a symlink or special file is not served at all, so a published manifest
  always describes the whole directory. Filesystem errors are reported without
  host paths.
- **No activation.** Reading a skill never loads it into a workspace or runs a
  script. `skills_run` keeps its own bundle-digest pin and privilege grant.

Dashboard ZIP import publishes each skill's whole directory, so scripts and
assets become owner-tier content and the revision records whether it carries
executable assets. The importer refuses archives with symlink or special-file
entries, ignores platform metadata and files outside a skill directory, and
rejects a single skill over the served per-skill bounds with a per-item
`LIMIT_EXCEEDED` result instead of publishing it partially. The executable
owner is [`apps/runner/src/skill-archive.ts`](../../apps/runner/src/skill-archive.ts).

## MCP Apps views

The [workspace explorer](../mcp-api/skills-apps-and-prompts.md#mcp-apps-workspace-explorer) is an inline
view the host renders in its own sandboxed frame. It adds no authority:

- **No credentials in the view.** The server-bundled HTML carries no token,
  key, signed URL, or session state, and declares no network allowances, so it
  cannot reach the API or anything else directly.
- **Existing authorization only.** Every read is an ordinary `tools/call`
  relayed by the host and authorized like a direct model call: the principal
  comes from the MCP session and the runner re-checks workspace ownership,
  lifecycle, and any `repositoryId`. The workspace-bound endpoint's binding
  scopes only the Skills extension: it is the render tool's default workspace,
  but it does not confine the view's reads, which reach any workspace the
  principal owns, exactly as the model's own calls do. The render tool resolves
  its workspace through `workspace_status`, so a foreign workspace is
  indistinguishable from a missing one.
- **Read-only allowlist.** The view calls only inspection tools; execution,
  writes, deletion, Git transfer, lifecycle changes, and gateway proxying are
  out of its reach. This list constrains the shipped view, not the host, which
  can already call any tool the session may call.
- **Hostile content.** Repository files, diffs, task output, and messages are
  rendered as text only, from a fixed element and attribute allowlist.
- **CSP.** The host-enforced policy from `_meta.ui.csp` (every allowlist empty)
  is the view's only Content Security Policy. The document sets none of its
  own, because hosts inject bridge scripts into it that a hash-pinned
  `script-src` would block; a build-time check keeps `</` and `<!--` out of the
  inline script so content cannot end the script element.

## Tool profiles, prompts, context resources, and remediation

These [MCP surfaces](../mcp-api/connection-and-workflow.md#tool-profiles) change what a client sees, never
what it may do:

- **Profiles are presentation.** `?profile=core` shortens `tools/list`; every
  registered tool stays callable by name, and authentication, scopes, the
  automation switch, and the runner's own checks run at `tools/call` exactly as
  under `full`. The API sets the profile from the validated query after
  authentication, so a client cannot change it mid-session, and an unknown or
  repeated value is refused rather than widened.
- **Prompts grant nothing.** A prompt returns fixed server text around
  bounded, shape-checked string arguments and calls no tool.
- **Context resources reuse the tool path.** A `cloudharness://` resource read
  is a bounded, allowlisted projection of `workspace_status`, `git_status`,
  `git_diff`, and `agent_list` issued through the session's principal-bound
  runner call. Ownership is checked first, and a foreign workspace, an unknown
  one, and an unauthenticated session all read as the same not found, with no
  runner text echoed. Budgets, usage, free-form terminal reasons, owner IDs,
  and capability details stay out of the projection.
- **Remediation is server text.** `error.remediation` is built from the error
  code, the tool name, schema-checked identifiers in the input, and fixed
  summaries; it never repeats the error message. `dashboardUrl` is a relative
  path on the harness origin from a fixed allowlist the schema enforces,
  emitted only where the instance serves the Dashboard and never to a managed
  API-key session (decided from the server-set key id, not caller input), so
  it can carry no ID, token, or host.
- **Prompts are remote only.** Local stdio and local HTTP servers advertise
  neither prompts nor context resources.

## Privileged execution and operator approval grants

Standard executors strictly preserve `--read-only`, `--cap-drop ALL`, `--security-opt no-new-privileges`, and user `10001:10001`. Sudo/root execution is treated as an explicit owner-approved threat model weakening (as unrestricted executor egress would be; no raw `bridge` profile is selectable).

When `exec_run` is invoked with `privileged: true`:

1. Privileged execution is supported in `cloudflare-access` mode (where the operator dashboard is authenticated via Cloudflare Access) and is disabled in `owner-bearer` and `oidc` modes, which have no operator dashboard, to prevent self-approval.
2. In `cloudflare-access` mode, an unapproved request is rejected with `PRIVILEGE_APPROVAL_REQUIRED` and returns a single-use `grantId` bound to the command and working directory with a 60-second TTL.
3. The operator must explicitly approve the grant via the authenticated Dashboard BFF API (`POST /api/v1/privilege-grants/:grantId/approve`). MCP clients cannot self-approve.
4. The caller provides the `approvalGrantToken`. The runner validates the grant and command/cwd hash, atomically consumes it (single-use), and executes the command in an isolated ephemeral container with `try/finally` cleanup. The standard executor container remains permanently hardened and unmodified.

`skills_run` uses the same grant store, bound to the skill name, script and
expected bundle digest. The workspace cockpit's Automation tab completes it in
one owner action: the BFF answers an ungranted run with HTTP 428 carrying only
the grant id and expiry (`sendRunnerResponse` in
[`apps/api/src/dashboard-response.ts`](../../apps/api/src/dashboard-response.ts)),
the owner confirms the named skill, script and digest, and the page approves the
grant and retries with it. The grant id lives only in that confirm action's
closure: never in browser storage, the URL, or a query cache. In the React
Dashboard that closure is `pendingSkillGrant` in
[`apps/dashboard/src/features/workspace-cockpit/skill-run-grant.ts`](../../apps/dashboard/src/features/workspace-cockpit/skill-run-grant.ts),
which retries the frozen first request unchanged and rejects a grant still waiting
when the dialog closes or the tab unmounts. A script that exits
non-zero is answered with HTTP 422 carrying the same bounded, redacted projection
as a successful run, never the runner's error text; other execution failures stay
generic server errors. A skill-run grant record persists its request descriptor
in runner state and shows it to the owner on the Approvals page, so `skills_run`
arguments, which that descriptor names, must never carry secrets.

The Dashboard Approvals page lists grants in every state the runner returns,
labelled with their real status, and offers Approve and Reject only for an
unexpired pending grant; only those count toward the rail badge. A decided,
consumed, or expired grant is shown without actions, so the page never invites
a decision the runner would refuse. The owner is `grantIsActionable` in
[`apps/api/dashboard/dashboard-render.js`](../../apps/api/dashboard/dashboard-render.js).

The `bash` tool has no privileged path: its `workspace` target delegates to
unprivileged `exec_run`, and privileged commands stay on `exec_run` with the
grant flow above. Its `toolbox` target, off unless the operator sets
`PACKAGES_ENABLED=true`, runs each command in a fresh executor-image container
with the same hardening flags, `--network none`, no mounts, no secrets, and no
Docker socket. The container is created before it is started, so it exists by
name before any stop decision; on exit, timeout, output bound, or abort the
runner removes it by that exact name and retries for about 10 seconds until
Docker reports it gone. Two backstops cover a runner that dies or a removal
that keeps failing: an in-container `timeout` deadline slightly beyond the
caller's timeout, and the periodic reaper, which removes this instance's
toolbox-labelled containers older than the longest command timeout plus a
margin. `TOOLBOX_MAX_CONCURRENT` caps how many toolbox containers run at once,
so toolbox calls cannot take more than that many executor-sized memory, CPU,
and pid budgets from the host. The
executable owner is
[`apps/runner/src/toolbox-runner.ts`](../../apps/runner/src/toolbox-runner.ts),
with evidence in
[`test/integration/bash-toolbox.docker.test.ts`](../../test/integration/bash-toolbox.docker.test.ts).

The public contract fixes remote transfers to `origin`, permits only branch
push refspecs, rejects raw deletion refspecs, and permits force and deletion only
through a lease: an expected object ID (compare-and-swap or delete-if-match) or
an expected-absent create. Policy refusals from the remote (`[remote rejected]`)
are reported as non-retryable `FORBIDDEN`, never as a transport failure. Private clone/fetch/pull require GitHub App Contents read
access, or the
[operator fallback](executor-and-repositories.md#operator-supplied-github-credential-fallback); push requires Contents read and write
access, or the operator fallback. Each transfer helper mounts only its own
transfer repository and, when its mode needs it, the checkout: never the whole
workspace directory. A command the repository configures that Git runs during an
import or a stage therefore cannot reach another transfer's repository, so
nothing can rewrite a staged push clone between its stage and its push. The
checkout is read-only while it is staged, the staged clone is read-only while it
is inspected, and the fetched transfer repository is read-only while it is
imported. The checkout is always bound from its tree root,
never a scoped `repos/<alias>` path: the executor can replace that path with a
symlink, and Docker would follow it on the host, while the helper resolves it
inside its own mounts. Because the checkout and the staged clone are separate
mounts, staging copies objects instead of hardlinking them, so the resumed
executor cannot edit a staged object in place; the copy is the cost of that. The executable boundary
and its evidence are
[`apps/runner/src/workspace-service.ts`](../../apps/runner/src/workspace-service.ts),
[`worker/git-transfer-helper.sh`](../../worker/git-transfer-helper.sh),
[`apps/runner/test/git-transfer-leak.test.ts`](../../apps/runner/test/git-transfer-leak.test.ts),
and
[`test/integration/git-transfer-helper.docker.test.ts`](../../test/integration/git-transfer-helper.docker.test.ts).
Live private-repository verification remains owner-supplied evidence.

## Secrets management and ingest-time stream redaction

Cloud Harness provides credential management partitioned by scope, lifecycle, and encryption boundaries:

1. **Secret Scopes and Precedence:**
   - **Global Secrets:** Active global runtime secrets are bound to the authenticated principal identity and automatically inherited by every remote Docker workspace created by that principal.
   - **Environment Secrets:** Scoped to a specific project environment. Injected only when the client explicitly provides both `environmentId` and `confirmEnvironmentInjection: true` in `workspace_open`.
   - **Precedence Rule:** When a key collision occurs, environment secrets override global secrets with the same name.
   - **Local Stdio Limitation:** Retained secret discovery and injection are unsupported in local stdio workspaces.

2. **Purpose Classification:**
   - Secrets have a `purpose` attribute (`runtime` vs `provisioning`). Only `runtime` secrets are injected into executor container environments; `provisioning` secrets are excluded from runtime container injection.

3. **Encryption at Rest & Write-Only Boundary:**
   - Secret values are write-only through the authenticated, CSRF-protected Dashboard BFF API.
   - Submitted values are encrypted at rest using AES-256-GCM via the versioned runner keyring (`SECRET_KEYRING_FILE`). Ciphertext is stored in SQLite (`secret_versions`, `global_secret_versions`, `workspace_secret_snapshots`, `workspace_secret_snapshot_headers`).
   - Neither the browser dashboard nor MCP tools (`secrets_list`) ever return secret values or ciphertext.
   - During executor creation, runtime secrets are briefly written to an ephemeral mode-0600 host environment file for Docker creation and immediately removed.

4. **GitHub Credential Injection (Explicit Owner-Approved Weakening):**
   - `GH_TOKEN` and `GITHUB_TOKEN` are accepted secret names, unlike every other control-plane, GitHub App, and toolchain name, so an operator can authenticate the executor's bundled `gh` CLI without an interactive login.
   - Because they are ordinary runtime secrets, they are also inherited by every remote workspace of that principal (global scope) or by the selected project environment, and any process in the executor can read them. This is the only harness-supported path that places a repository credential inside an executor environment, and it is an operator opt-in rather than a default: no secret exists unless the operator creates one. (The [native subscription login exception](agent-engines-and-accounts.md#native-subscription-login-the-second-owner-opt-in-credential-exception) places a provider login in an agent container, never in an executor.)
   - Egress is the shipped default, so a credential readable by repository-controlled code is exfiltratable by that code. Mitigate by using a fine-grained token limited to the repositories the workspace needs, or by switching the instance default or the individual workspace back to `network-none`.
   - `GITHUB_APP_*`, `RUNNER_*`, `ACCESS_*`, `CF_*`, `CLOUDFLARE_*`, `HARNESS_*`, `CH_*`, `DOCKER_*`, `XDG_*`, `NPM_*`, `UV_*`, `BUN_*`, `PNPM_*`, `GIT_*`, and `LD_*` names remain reserved and are rejected at both the dashboard and runner boundaries.

5. **Ingest-Time Stream Redaction (Defense-in-Depth):**
   - Secret values meeting the minimum length threshold (≥ 4 UTF-8 bytes) are compiled into the runner's streaming redactor.
   - Streaming task, shell, and session stdout/stderr chunks are sanitized—including matches spanning stream chunk boundaries—before retained memory buffering, preserving monotonic byte cursor offsets. Synchronous `exec_run` command outputs and worker error messages are sanitized after capture before return.
   - Redaction is defense-in-depth: it targets exact raw byte matches and does not match transformed, encoded (e.g., base64 or hex), hashed, or partial secret derivatives. Repository code and commands must not deliberately echo secret material.

Repository-manifest deployments are named commands, not a secret broker. They
execute with the same unprivileged executor environment and network mode as
other repository commands; the harness does not inject host or deployment
credentials. Their manifest parsing and execution owner is
[`worker/harness-worker.mjs`](../../worker/harness-worker.mjs).

## ChatGPT-plan tokens (prototype)

The off-by-default `cloud-harness chatgpt` command stores rotating OpenAI OAuth tokens in
`chatgpt-oauth.db` beside the runner state database: a `0600` file holding one secret-keyring
envelope per principal. The tokens stay in the runner. They are not model provider
credentials, so they never enter a gateway snapshot, a container, the browser, a trace or an
MCP result. ID tokens are checked at sign-in and not kept. Eligibility and the reasons for
refusing hosted use are in [ADR 0018](../adr/0018-chatgpt-plan-oauth-prototype.md).

## Managed toolbox packages

Managed packages let an agent keep a CLI tool across workspaces and redeploys
without changing the executor image. They are off unless the operator sets
`PACKAGES_ENABLED`, and they stay inside the trust domain the owner already
accepts: a package runs with exactly the authority of any other command in a
workspace executor, never more. The decision and rejected alternatives are in
[ADR 0003](../adr/0003-terminal-bash-and-managed-toolbox.md).

- **Plan, then digest-bound approval.** `packages_plan` resolves an exact
  version, lock, dependency count, size, and binaries without writing a release.
  `packages_apply` accepts only that plan's digest. With
  `PACKAGES_APPROVAL_MODE=required` the plan must first be approved on the
  Dashboard; any change to the plan changes the digest and invalidates the
  approval. Owner-bearer deployments have no Dashboard approver, so the runner
  refuses applies in that mode until the operator chooses `none` explicitly.
- **Isolated builder.** Resolution and builds run in a short-lived container
  from the pinned executor image with the same hardening as an executor
  (non-root, dropped capabilities, read-only root, resource bounds). Its only
  network is the provisioning network. The provisioning proxy is shared with
  toolkit acquisition helpers and has one allow-list: its `ALLOWED_HOSTS`
  (the Git and toolkit hosts set in Compose) plus the registry hosts the
  operator lists in `PACKAGES_PROXY_HOSTS`, each including its subdomains. A
  builder can therefore reach those Git and toolkit hosts too, and toolkit
  helpers can reach the opted-in registries. Before resolving, the runner
  probes the ecosystem's registry hosts through the proxy, and a refused host
  fails the plan as `UNAVAILABLE` naming that host. The builder receives no
  control-plane credential, workspace secret, or GitHub token, and user values
  reach it only as positional arguments. Resolution happens before approval,
  so it must not run package code: uv runs with `--no-build` (wheels only, no
  source-distribution build backend), and npm lifecycle scripts stay off
  unless `PACKAGES_NPM_LIFECYCLE_SCRIPTS` allows them.
- **Verified, immutable releases.** After the build the runner removes the
  builder, walks the staged tree (rejecting links that leave it, special files,
  and trees over `PACKAGES_MAX_RELEASE_BYTES`), records its digest and SBOM,
  and launch-checks every binary in a container with no network. Only then is
  the release published and bound. Executors and toolbox containers mount
  releases read-only under `/opt/chm-packages/<releaseId>`, so a workspace
  cannot alter a release another workspace uses.
- **PATH order.** Managed `bin` directories come after the workspace user's
  own `~/.local/bin` and before the image's system directories, so a managed
  package can add a command but a binary-name conflict between bindings is
  refused at plan and again at publish.
- **Crash recovery and cleanup.** Applies are durable rows; plan
  resolutions in progress are runner memory and are lost on restart. On
  startup the runner fails applies a crash interrupted, removes their staging
  trees, and marks releases whose tree is missing; an absent packages root
  marks and removes nothing, and a reconcile failure is logged without
  blocking startup. A missing release whose directory returns is restored only
  if its tree digest still matches, and its directory is removed otherwise.
  Uninstalling a binding and hourly garbage collection remove only releases no
  binding, profile, or retained history references, under the packages root.
  Profiles record which releases each running workspace mounts.
- **Residual risk.** A malicious or compromised package runs with workspace
  authority in every workspace bound to it. Approval, pinning, the network
  boundary, and rollback narrow that risk; they do not make untrusted packages
  safe.

Owners:
[`apps/runner/src/package-service.ts`](../../apps/runner/src/package-service.ts),
[`apps/runner/src/package-store.ts`](../../apps/runner/src/package-store.ts),
[`apps/runner/src/package-builder.ts`](../../apps/runner/src/package-builder.ts),
and [`deploy/provisioning-proxy.mjs`](../../deploy/provisioning-proxy.mjs).
Configuration is described in
[configuration](../configuration.md#managed-toolbox).

## Storage and state limits

Workspace paths are server-generated and checked beneath the configured jobs
root. Worker paths reject absolute/traversal paths and symlink escapes. SQLite
stores workspace/principal, project/environment, encrypted-secret reference,
hashed API-key metadata, GitHub installation, artifact metadata, and redacted
audit state. Artifact
payloads use a separate runner-confined bounded root. Raw secret values are
encrypted with a versioned runner-held keyring and are never returned to the
browser; the keyring and GitHub App private key never cross into API, ingress,
or executor surfaces. Their executable owners are
[`apps/runner/src/metadata-store.ts`](../../apps/runner/src/metadata-store.ts),
[`apps/runner/src/artifact-store.ts`](../../apps/runner/src/artifact-store.ts), and
[`apps/runner/src/secret-keyring.ts`](../../apps/runner/src/secret-keyring.ts).

Repository files may remain private to executor UID 10001. The runner meters
an active workspace with a fixed command inside its executor and checks a
newly cloned workspace with a no-network, capability-free helper mounted
read-only on the generated workspace path. A transient measurement failure is
retryable and does not close the workspace; only a successful measurement over
the ceiling triggers cleanup. If the host UID cannot remove executor-owned
files, cleanup uses a separate fixed no-network, capability-free helper;
startup reaps interrupted ephemeral helpers.

The current storage ceiling is not a hard quota. Per-principal workspace
admission, a host free-space floor, operation-boundary checks, and periodic
reaping reduce risk, but a process can still fill the shared filesystem between
checks. The shipped `MAX_ACTIVE_WORKSPACES_PER_OWNER` default already permits three
counted workspaces per principal, and raising it multiplies the per-workspace
container bounds rather than replacing them: every counted workspace keeps its own
memory, CPU, pid, and byte limits, and only their number grows.
Monitor the host and use a dedicated quota-backed filesystem before accepting
untrusted workloads.

The GitHub Actions SSH identity is separate from the operator's normal key and
must be installed with OpenSSH `restrict` plus the root-owned deploy forced
command. The wrapper accepts only the fixed deploy action and one exact commit
SHA, so broader privileges on the interactive operator account are not exposed
through the automation key.

Close/TTL removes the executor and workspace directory. Shell/session/task
state is in-memory and disappears on runner restart. Startup restarts surviving
executors to stop processes whose handles were lost; this remains a durability
limitation, not a security guarantee.

### Agent traces

Agent traces are off unless the operator sets `AGENT_TRACES_ENABLED`. When on,
the runner stores, per coding-agent run, span identifiers, timings, token
counts, cost, outcomes, bounded error classes, a closed allowlist of span
attributes, and a one-way `sha256:` digest of each tool input's canonical JSON
with the values of credential-named keys removed. It never stores prompts,
model output, raw tool arguments, auth headers, tokens, or the agent
environment. The only optional content is a tool-input preview, default `0`
bytes and capped at 512, built from a redacted copy (credential-named keys lose
their values; token- and key-shaped strings are replaced). Redaction runs only
for the preview, uses bounded patterns over at most the first 4 KiB of each
string, and walks a bounded share of the input, so an oversized or adversarial
tool input cannot stall the runner; the digest matches no patterns at all. The
redaction and attribute allowlist are owned by
[`apps/runner/src/agent-trace-recorder.ts`](../../apps/runner/src/agent-trace-recorder.ts)
and
[`packages/contracts/src/agent-traces-api.ts`](../../packages/contracts/src/agent-traces-api.ts).

Every read is scoped to the caller's principal, and a foreign trace is
reported exactly like a missing one. The API and Dashboard parse runner
results through the strict trace schemas, so an unexpected field fails closed
instead of reaching a client. Traces have bounded retention, a per-trace span
cap, and a per-principal quota. Exports are pull-only documents returned to
the owner; the harness opens no egress to a trace collector.

### Notifications

Notifications are off unless the operator sets `NOTIFICATIONS_ENABLED`. A
notification stores identifiers, its kind, a title bounded to 160 characters
and passed through the trace redaction (token- and key-shaped strings are
replaced, control and format characters removed), a primary relative
`/dashboard` link, and optional related `links`; never prompts, agent output,
issue bodies, or credentials. The primary link and the `trace` link must be
relative `/dashboard` paths without dot segments. A finished automation may add
two external links, and nothing else can:

- `pullRequest`, only when the URL the runner recorded from GitHub's answer to
  its own pull request call is exactly
  `https://github.com/<rule repository>/pull/<number>`.
- `source`, the page of the issue or pull request that started the run, only
  for providers that pin that URL's host when the delivery is normalized:
  GitHub (checked against the repository), Linear (`https://linear.app/`) and
  Jira (built from the connection's site). A custom webhook's URL is chosen by
  its sender, so it is never linked, and a workflow whose recorded provider
  disagrees with its connection gets no source link.

Both are re-checked by the contract and again by the Dashboard: a canonical
`https` URL with no user info, query or fragment, at most 300 characters. A
webhook sender, an agent or an issue author therefore cannot steer a
notification to an arbitrary host or put a credential in a link. Inbox reads and
writes are scoped to the session principal, and marking another principal's
notification is reported as not found and changes nothing. Delivery adds no
egress: the MCP Events channel uses the existing webhook sender and its callback
rules, and the GitHub channel only reports the automation's own comment.
Turning the MCP Events channel off also abandons the pending webhook deliveries
of the affected notifications, so a disabled preference stops the external send.
Owners:
[`apps/runner/src/notifications/notification-emitter.ts`](../../apps/runner/src/notifications/notification-emitter.ts)
and
[`packages/contracts/src/notifications-api.ts`](../../packages/contracts/src/notifications-api.ts).
