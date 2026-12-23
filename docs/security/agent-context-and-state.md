# Agent context and state security

Part of the [security model](../security-model.md).

## Provenance and workspace context security model

Cloud Harness MCP provides vendor-neutral coding context across AI agents (Claude, Codex, Cursor, Aider) while maintaining strict boundaries against prompt injection and privilege escalation:

### Passive discovery and zero execution

- `workspace_context` passively inspects allowlisted instruction files (the candidate list is `INSTRUCTION_CANDIDATES` in [`worker/harness-worker.mjs`](../../worker/harness-worker.mjs)), language manifests, and declared test commands.
- Passive discovery performs **zero script executions**, invokes no package managers, and triggers no Git hooks.
- Files are read under strict size and time bounds (max 256 candidate files, 250ms deadline, 32 KiB default response budget).

### Immutable provenance attribution

- Provenance (`source`, `trust`, `mutableBy`, `contentSha256`, `discoveredAt`) is assigned exclusively by the trusted Runner control plane based on physical boundary locations:
  - `built-in` (`trust: trusted-control-plane`, `mutableBy: release`)
  - `owner` (`trust: owner-controlled`, `mutableBy: owner`)
  - `workspace` (`trust: untrusted-executor`, `mutableBy: workspace-process`)
  - `repository` (`trust: untrusted-executor`, `mutableBy: repository-commit`)
- Repository text claiming `source: built-in` or `source: owner` is ignored; the Runner stamps canonical repository provenance.

### Adversarial output-boundary containment

- In `structuredContent`, repository text is encapsulated inside `data.manifest.items` under `trust: untrusted-executor`.
- In text projections (`content[0].text`), items are formatted with trusted boundary markers and JSON-escaped excerpts to prevent delimiter breakout or fake system header forgery.
- Malicious instructions in repository files cannot create persistent SQLite memories without explicit authenticated tool mutation calls.

### Repository guidance in managed-agent context

`agent_spawn` places applicable repository guidance into a managed agent's
first message so the agent follows repository conventions without the caller
pasting them. That moves repository-controlled text into a model's context, so
the boundary is explicit; the composer is
[`packages/contracts/src/repository-guidance.ts`](../../packages/contracts/src/repository-guidance.ts):

- The guidance is wrapped in a `cloudharness_repository_context` block marked
  `trust="untrusted-executor"` whose preamble states it is repository content,
  not platform, operator, or system policy, and cannot override them. Repository
  text that imitates the block or task delimiters is neutralized, so it cannot
  close the block or impersonate the caller's task.
- Worker output is executor-controlled, so the runner re-validates and
  re-bounds every path, hash, and size before composing. Paths are
  repository-relative; candidates are resolved through the worker's
  workspace-confined path check, so a symlink that escapes the checkout is never
  read, and files beyond the scan bound are reported unreadable rather than
  read.
- Client configuration files (for example `.aider.conf.yml`) are discovered for
  visibility but their content is never injected, because tool configuration
  commonly carries API keys.
- The block is bounded per document and in total, and also by the agent's input
  budget and the runtime's start-record bound. The agent log records paths,
  skip reasons, and digests only, never guidance content.
- A failed scan fails the agent closed instead of starting it silently without
  guidance; `repositoryContext: "none"` is the caller's explicit opt-out.

### Project launch defaults and project knowledge

A Project's launch defaults (`workspace_open({ projectId })`,
`agent_spawn({ projectId })`; contract in [`docs/mcp-api/workspaces.md`](../mcp-api/workspaces.md#project-launch-defaults),
resolver in [`project-launch.ts`](../../apps/runner/src/project-launch.ts)) keep
the owner as the only source of authority:

- Defaults are written only from the Dashboard, by the owner, under a
  generation fence and an audit event; no MCP tool writes them.
- A pinned `environmentId` is an explicit owner authorization recorded at the
  Project level. Setting or changing it requires a confirmation that is stored
  with the audit event, and the environment must be an active environment of
  the same project. A launch with an unconfirmed, deleted or moved pin fails
  closed. A caller can never name a different environment, only drop it with
  `omitProjectEnvironment`.
- Every per-call field may only narrow a default; a widening is refused as
  `FORBIDDEN` before any record, clone or container exists. The project preset
  fills an omitted `agent_spawn.preset`, a caller preset must be at or below
  it, and the result is still admitted against the owner execution policy, so
  a preset in the defaults never grants more than the policy does.
- A workspace opened from a project stays bound to it. Its agents are governed
  by that project's policy; once the project is deleted the binding resolves to
  an unknown project and admission fails closed instead of falling back to the
  Global policy.

The `<project-knowledge>` block an agent of such a workspace receives
([`project-knowledge.ts`](../../apps/runner/src/project-knowledge.ts)) is marked
`trust="untrusted-context"` and states that its notes grant no permission and
never override the task, repository guidance or owner policy. Note text that
imitates the block or item tags is neutralized, control characters are dropped,
every note passes the workspace secret redactor before it is measured, and the
block is bounded. The agent log records item ids, digests and sizes only.
The block reads `knowledge_items` only: project items, then repository items of
the guided checkout's repository key, each still labelled with its id, kind and
scope.

Knowledge stays principal-scoped: another principal's item, repository item or
memory copy reads as `NOT_FOUND`, a workspace reaches repository items only of
its own checkouts, and the memory migration reads only the caller's memories.
The copy of a legacy memory note (written by the deprecated `memories_write`
alias in the same transaction as the note, by the copy at runner start, or by
the owner-initiated migration) passes the owner's
environment secret values, the owner's active global secret values, the GitHub
fallback token, the workspace redactor for workspace notes, and the trace secret
patterns before it is stored, so a secret in a note does not reach the knowledge
store, its search index or an admission block. A copy that cannot be redacted or
written is retired instead, and the schema v18 upgrade moves no copy into a
scope that admission reads. The unredacted copies schema v10 made are marked out
of date by the v18 upgrade, so the copy at runner start rewrites each one the
owner has not deleted through the same redaction; one it cannot rewrite (a
title conflict, a skipped or invalid memory, or a redactor that cannot be
built) is retired rather than left readable. Redaction covers only the current
values of active secrets: an archived, deleted or rotated-away value is not
removed from a copy. The migration never edits or deletes a memory and reports conflicts by
id and reason, never by title or content.

Post-run "Save as Project Knowledge" suggestions are built from runner-recorded
facts (terminal status and reason, failing tool names, error classes), passed
through trace and secret redaction, and never include model output. Only the
owner turns one into knowledge, on the Dashboard; an agent cannot accept its
own suggestion, so a compromised run cannot plant instructions for the
project's later agents.

### Persisted agent sessions

With `AGENT_SESSION_PERSISTENCE_ENABLED`, the runner keeps each agent's Pi
conversation (prompts, replies, tool calls, and tool results, which can include
repository content) so `agent_spawn.continueFrom` can start a new agent from
it. The store and its checks are owned by
[`apps/runner/src/agent-state-repository.ts`](../../apps/runner/src/agent-state-repository.ts):

- Sessions live only in the runner's state database, scoped to the owner,
  workspace, and workspace generation that created them. The agent gets no
  mount, database path, or credential for them: the runner sends the history
  in the agent's start record over the existing protocol channel, and the
  agent reports new messages back the same way. No MCP tool returns session
  content; status reports only counts and flags.
- The agent's model lease is redacted from every reported message. Nothing
  else is changed, so the history replays exactly. Stored messages therefore
  keep raw model and tool content, such as file contents the agent read; unlike
  caller-facing events and logs, they do not pass through the redactor
  (`redactSecretDeep` in
  [`apps/agent-runtime/src/session-replay.ts`](../../apps/agent-runtime/src/session-replay.ts)
  is the only scrub). A session is replayed only into a continuation on the
  same model profile, and its content is never returned through MCP.
- The rows sit in the runner state database for the configured retention. The
  pre-deploy backup in
  [`deploy/scripts/deploy-release.sh`](../../deploy/scripts/deploy-release.sh)
  copies that whole database, so a session can outlive its retention inside a
  backup set under `/var/lib/cloud-harness/backups`; treat those backups as
  holding repository content.
- The runner appends a message only from the running agent of the current
  runner epoch and agent generation, and only at the next sequence number.
  Each log carries a chained SHA-256 digest that the runner and the runtime
  both verify before replay, so a gap, a stale writer, or a corrupted row
  stops continuation instead of feeding a model altered history. Message count
  and bytes are bounded per session, and the stored bytes of all sessions are
  bounded per workspace, owner, and instance. A continuation copies its
  predecessor's whole log, so the copy counts against those budgets at
  admission. In Access mode one owner can use up the instance budget before
  reaching its own, which then stops recording for other owners' new
  messages; size `AGENT_GLOBAL_SESSION_BYTES` for the expected owners.
- Continuation is never automatic. It needs an explicit spawn by the same
  owner in the same workspace generation, passes normal spawn admission and
  budgets, and gets a fresh container and lease. Each session has at most one
  successor.
- Closing or expiring the workspace deletes its sessions, and sealed sessions
  are purged after their retention.

## Agent tool effect receipts

The runner records every proxied agent tool call in an owner- and
workspace-scoped effect ledger in its state database, so a repeated delivery
returns the original outcome instead of acting twice
([`docs/mcp-api/agent-sessions-and-engines.md`](../mcp-api/agent-sessions-and-engines.md#agent-tool-receipts-and-replay) describes the
behaviour the model sees):

- A receipt is the exact tool result text the model received, bounded like any
  tool result. It can hold repository content, including secrets a read
  returned, so result text is stored only for an agent spawned with session
  persistence or on the durable engine, the only cases a continuation can
  replay it, and only up to a
  per-lineage byte cap. Every other effect keeps its payload and result hashes
  only. Stored text stays in the runner's state database, is never returned by
  an MCP tool, and has the agent's model lease redacted before it is stored.
  Receipt content is cleared after the session retention, and the workspace's
  receipts are deleted when it closes, expires, or is compacted.
- The runner never re-issues a mutation on its own. A mutation whose outcome
  was lost is settled by reading workspace state through the same fenced
  executor path, never by repeating it, and an undecidable outcome is reported
  as unknown.
- A stale writer cannot change an outcome, usage, or session: each write
  requires the current runner epoch and the agent's generation, and no
  successor continuing the agent; recording an outcome also requires a running
  or cancelling agent in the active workspace generation.

## Agent missions and runner-side verification

A mission ([ADR 0013](../adr/0013-mission-fan-out-and-runner-verification.md),
[`docs/mcp-api/agents.md`](../mcp-api/agents.md) under `agent_spawn.mission` and
`agent_verify`) changes what a fan-out may spend and who may report it done.
It does not change what an agent may touch:

- **Only the runner reports `VERIFIED`.** The verdict comes from the
  runner-side verifier. It runs owner-pinned Project Verified Recipes through
  the same digest approval as `task_recipe`, plus changed-path checks.
  Credential-like files and worktree metadata always fail, and CI
  configuration fails unless the Definition of Done allows it. The verifier
  checks every path it would commit before it commits anything, so a refused
  file never enters a runner commit. Agent text,
  tool results and logs never feed it, and `agent_verify` is not a proxy
  operation, so an agent cannot verify itself.
- **Children only narrow.** A mission child cannot exceed its parent's proxy
  operations, budget or capability preset, and one that names no preset runs
  under its parent's, so its edits still pass the policy gate. Every member
  reserves its full
  caps from one pool in the spawn transaction, so a fan-out cannot overdraw
  the pool, whatever its concurrency.
- **An orchestrator agent spawns only through the same admission.** The
  brokered `mission_spawn` and `mission_status` operations need a preset
  agent whose profile lists them, and each call is decided by the coding
  broker's gate and recorded as a receipt before the runner runs it; neither
  reaches the executor or carries a credential. The runner forces the parent
  (the caller), the profile, the runtime and the idempotency key, and the
  strict input refuses every other field, so a child is narrowed, reserved
  and preset-admitted exactly as an owner spawn of that parent. A child also
  inherits its parent run's admitted project recipes (or a narrower list),
  so it never runs a recipe without asking that its parent would have had to
  ask for, and a parent whose preset run cannot be read refuses the spawn. A
  brokered child never runs its own dependency install: it shares the install
  of the running agents. Brokered
  spawns stop `AGENT_MISSION_LIMITS.maxBrokeredSpawnDepth` levels below the
  root. The gate decides both operations as a `read`, so a policy's action
  rules and approval roles do not single them out: the owner controls
  orchestration by withholding `mission_spawn` at spawn (from the profile's
  `maxProxyOperations` or the spawn's `proxyOperations`), and every child it
  can make is bounded by the narrowing, pool, preset and depth rules above. `mission_status` answers only for the caller's own mission, under its
  principal and workspace, through a redacted projection without lease,
  profile, logs or terminal reason text; any other agent reads as not found.
  There is no proxy operation for `agent_verify`, `ship` or remediation.
- **A worktree is not a sandbox.** Mission children with
  `isolation: "worktree"` work in their own linked worktree, but they share
  the workspace executor and its authority. Worktrees prevent overlapping
  edits and allow deterministic merges; they do not contain a hostile agent.
  The threat model stays single-owner.
- **Reconciliation never overwrites, and only a pass keeps commits.**
  Verification commits on the checkout's current branch. A merge conflict is
  reported, never resolved. Any outcome other than `PASSED` resets the branch
  to the commit it held when verification started and keeps the working
  tree, so no runner commit survives a failed check or an interrupted
  reconcile. A worktree member that did not succeed is never merged. A member
  without its own worktree edits a tree that is reconciled (the checkout, or
  the worktree of a member that succeeded). If such a member did not succeed
  but applied any mutation, `exec_run` included, verification is blocked
  with `FAILED_MEMBER_CHANGES`, because the runner cannot separate its
  leftovers from the work of the agents that succeeded.
- **Worktree cleanup is scoped and never forced.** Once a mission is closed
  and all its members have settled, the runner removes only that mission's
  own worktrees, and only those that are clean and whose branch the checkout
  already contains. Git's own refusals (`worktree remove` without `--force`,
  `branch -d`) keep anything else for inspection until the workspace closes.
- **Evidence is data, not instructions.** Recipe output tails are redacted
  and bounded before they are stored. A remediation agent receives them
  quoted inside a fixed prompt, as data.
- **The stuck-loop guard is deterministic.** It compares normalised failure
  fingerprints and never asks a model. It can only steer an agent or end it;
  it never grants anything.

## Scoped SQLite memories with optimistic concurrency

- Memories are stored in SQLite `StateStore` (schema v5), isolated by `principal_id`:
  - `owner`: Principal-wide, persistent across workspaces
  - `repository`: Scoped to `(principal_id, repository_key)`, persistent across workspaces for that repository
  - `workspace`: Scoped to `(principal_id, workspace_id)`, reaped when the workspace is closed
- Mutations enforce Optimistic Concurrency Control via `expectedGeneration` (CAS) and automatic TTL expiration.

## Declarative lifecycle hooks & sandboxed execution

- Hooks are defined in `.cloud-harness/hooks.json` supporting declarative JSON format with named lifecycle events (`on_workspace_open`, `post_checkout`, `pre_commit`, `post_commit`, `manual`).
- Automatic lifecycle execution requires explicit owner activation (`hooks_activate`) pinned to the exact manifest SHA-256 digest.
- Modifying the hook script or manifest invalidates activation and blocks execution before process spawn.
- All hooks execute in the workspace's own unprivileged executor container, so they inherit its `networkProfile` (`dependency-access` is the shipped default, `network-none` the isolation opt-out), with no broker credentials and no Docker socket.

## Agents on dependency-access workspaces

An agent never runs a tool with network access. On a `network-none` workspace
its tools run in the executor. On a `dependency-access` workspace the runner
first runs a two-phase bootstrap, and every agent tool call then runs in a
separate network-disabled sandbox on the same checkout. The design and threat
model are in [ADR 0012](../adr/0012-two-phase-dependency-bootstrap.md).

- **Phase one installs without credentials.** Before any model lease or agent
  container exists, the checkout's `package-lock.json` is admitted (registry
  tarballs with sha512 integrity only) and `npm ci --ignore-scripts` runs once
  in a one-shot helper on the attested `dependency-access` path. The egress
  path is attested first, before the lockfile is read, so an unattested
  workspace always fails with `DEPENDENCY_EGRESS_UNAVAILABLE`. A no-network
  helper copies `package.json` and `package-lock.json` (no links, regular
  files only) into a staging directory beside the checkout that no workspace
  executor or agent sandbox mounts; the runner admits the staged lockfile
  there, and the install helper runs `npm ci` on exactly those bytes, checked
  against their SHA-256 before and after. The install helper mounts only the
  checkout and that stage and gets no secret, token, env file, Docker socket,
  user tools or cache. It uses empty user and global npm configs, so the
  checkout's `.npmrc` cannot redirect npm; a checkout with an
  `npm-shrinkwrap.json` is refused, since npm would prefer it over the
  admitted lockfile. A refused lockfile or failed install fails the agent
  too. Only a checkout with no lockfile, or a multi-repository
  workspace, is skipped, and only in `auto` mode. While another agent of the
  workspace runs, a spawn reuses the install in place instead of rewriting
  `node_modules` under that agent, and concurrent spawns share one install.
- **Phase two runs agent tools without network.** The sandbox
  (`cloud-harness-ag-<workspace>`) carries the executor hardening and
  resource bounds, `--network none` fixed in code, no env file (so no runtime
  secret, `GH_TOKEN` included, reaches an agent command), the user tools
  directory read-only, and a private tmpfs instead of the shared download
  cache. That way an agent cannot plant a binary or a cache entry that the
  networked executor would later run. After start the runner inspects it and
  removes it unless Docker reports network mode `none`, this instance's
  managed, workspace, role and generation labels, and a running, unpaused
  state. Any sandbox failure refuses the call; nothing falls back to the
  networked executor.
- **Cleanup is label-scoped.** The sandbox is removed by exact name only after
  its labels show this instance and workspace; a same-named foreign container
  is refused, never removed, also when a create fails after Docker reserved
  the name. Close, expiry, the end of the workspace's last active agent and
  every pause of the tree (a repository change or Git transfer) remove it,
  and a pause or release waits for a creation in flight. The startup sweep removes it like any managed container
  that is not an executor, and the next agent call recreates it for the
  current generation.

Residual risk: the sandbox shares the checkout with the networked executor, so
a file an agent writes can later run with network access when the owner runs
it there. Review agent changes before running them in the executor. Owners:
[`apps/runner/src/agent-tool-sandbox.ts`](../../apps/runner/src/agent-tool-sandbox.ts)
and `prepareAgentDependencies` and `executeAgentProxy` in
[`apps/runner/src/workspace-service.ts`](../../apps/runner/src/workspace-service.ts);
evidence:
[`apps/runner/test/agent-dependency-bootstrap.test.ts`](../../apps/runner/test/agent-dependency-bootstrap.test.ts),
[`apps/runner/test/agent-tool-sandbox.test.ts`](../../apps/runner/test/agent-tool-sandbox.test.ts)
and
[`apps/runner/test/agent-manager-dependency-bootstrap.test.ts`](../../apps/runner/test/agent-manager-dependency-bootstrap.test.ts).

## Third-Party Agent Toolkits & Provisioning Network Firewall

- **Network-isolated helpers:** Ephemeral helper containers run on a dedicated `cloud-harness-provisioning` network (`internal: true`) with no default gateway. Direct raw TCP sockets fail with `ENETUNREACH`.
- **Dual-homed egress proxy:** All outbound provisioning traffic is forced through `provisioning-proxy:3128`. The proxy enforces destination allowlists (`allowedGitHosts` + catalog endpoints), blocks private IP ranges (RFC1918), loopback, and cloud metadata (`169.254.169.254`), and connects directly to validated numeric IPs to prevent DNS rebinding.
- **Secret Purpose Classification:** Secrets are marked `purpose: "runtime" | "provisioning"`. Provisioning-only keys are delivered exclusively via stdin pipe to ephemeral helpers on tmpfs and are strictly excluded from runtime container environments (`docker inspect`).
- **Operator-provided `built-in` skills are trusted control-plane content:** a `BUILTIN_SKILLS_ROOT` directory is mounted read-only into every executor at `/opt/cloud-harness/skills`, the tier that outranks owner, workspace, and repository skills. The harness never writes to it, never copies it into the toolkit cache, and reports its provenance as `built-in` / `trusted-control-plane`; the runner rescans that same host directory when building the context manifest, so the mounted partition and the attributed one cannot diverge. `BUILTIN_SKILLS_ROOT` is the single reserved name for this tier: a caller can never supply it as workspace environment, and the worker falls back to the fixed `/opt/cloud-harness/skills` mount target when it is unset. Because the tier wins name resolution, an operator hosting content there — including licensed vendor material on their own host — overrides same-named skills from any other tier; that precedence is deliberate and is why the mount is operator-only and never caller-selectable. `skills_run` still requires the caller to pin the approved bundle digest, so a tampered script cannot be executed by replaying an older digest.
- **Licensed kit content is verified before it becomes owner-skills:** the `agentkit` toolkit kind is the only source that reads a paid, registry-published artifact. The runner resolves the signed manifest with the principal's stored licence token, verifies the manifest's Ed25519 signature against the pinned `AGENTKIT_REGISTRY_KEY_ID`/`AGENTKIT_REGISTRY_PUBLIC_KEY`, downloads the pre-signed artifact, and verifies its SHA-256 against that signed manifest before a single member is unpacked. No caller-supplied credential, key, or artifact URL is accepted, and a missing key or credential fails closed. Because the content is licensed rather than public, the kind is `owner`-scoped only: it is mounted read-only and never materialized into a repository that could later be published. Package inspection and extraction run in network-disabled helper containers (`--network none`, UID 10001, `--read-only`, `--cap-drop ALL`, `no-new-privileges`), archive members are validated as kit-relative before extraction, and the extracted tree must contain exactly one kit root with no pipes, sockets, or device nodes. The licence token must be a `provisioning`-purpose global secret, which the runtime envelope injection excludes; a `runtime`-purpose token is refused with `INVALID_INPUT`. The token is read from the secret store at resolve time and never enters the executor.

## Subagent Model Provider Credential Isolation & Gateway Control

- **Zero Credential Exposure:** Provider API keys (every provider in `packages/contracts/src/model-provider-registry.ts`) are write-only, encrypted in StateStore (schema v9) via `SecretKeyring` (AES-256-GCM) with domain-separated AAD (`purpose: "model_provider_credential"`). Keys are never injected into workspace environment variables, executor containers, or Pi subagent containers.
- **Runner-only Provider Requests:** Model catalog discovery (`apps/runner/src/model-catalog/`) is the runner's only outbound use of a decrypted provider key outside the gateway. Requests go through `apps/runner/src/model-provider-http.ts`: registry hosts only (or the operator's custom upstream host, or the public metadata host `models.dev`, which never receives a key), credential-free HTTPS on port 443, the resolved address checked against private and reserved ranges and pinned for the connection, no redirects, and bounded time and response size. Only an active credential is decrypted, for one listing, and the key is sent only in that provider's auth header in the credential's stored auth mode. For a provider whose registry entry names a session header (OpenCode Go's `x-opencode-session`), each listing also sends that header with a fresh random id, which identifies nothing; failures are reduced to fixed error categories, so neither the key nor provider response text reaches logs or the dashboard. Credential-backed catalog snapshots are keyed by principal, credential, and key version and are deleted with the credential. Only public, credential-free lists are shared across principals: OpenRouter's catalog and a registry provider's public models endpoint (`auth: 'none'`, OpenCode Go's), which is listed without any key and cached in memory only. OpenCode Go's per-model prices come from the public models.dev registry (`https://models.dev/api.json`), which OpenCode's own client reads; it is fetched without any credential through the same pinned, bounded client (`assertPublicMetadataUrl`) and cached in memory only.
- **Framed Stdin Control Transport:** Gateway configuration snapshots and credentials travel strictly over stdin via `docker exec -i` to the Gateway's internal Unix domain socket (`mode 0600`), ensuring secrets never appear in command-line arguments, environment variables, or disk logs.
- **RAM-Only Active Projections:** Model Gateway retains active credentials and profile revisions exclusively in memory. Each accepted snapshot replaces every credential and revision an earlier snapshot loaded, so a deleted credential or a revision the runner no longer exports is dropped from the gateway's registry on the next push instead of staying loaded until the gateway restarts. Profiles configured at gateway startup are kept: a snapshot revision that reuses one of their IDs is rejected. A snapshot is validated whole before it is applied, so a rejected one leaves the previous set active. A request already in flight completes with the key it started with, and a lease whose revision was evicted is refused as an invalid lease rather than falling back to another route ([`apps/model-gateway/src/control.ts`](../../apps/model-gateway/src/control.ts)). The runner pushes one snapshot at a time, each built after the previous push landed ([`apps/runner/src/agent-gateway-control.ts`](../../apps/runner/src/agent-gateway-control.ts)), and reconciles again after reserving the agent and before issuing its lease, so a snapshot built before the agent existed cannot leave its revision missing once the agent runs ([`apps/runner/src/agent-manager.ts`](../../apps/runner/src/agent-manager.ts)).
- **Strict SSRF Guard on Custom Endpoints:** Custom upstream endpoints are strictly validated for public HTTPS origins on default port 443. Query strings, fragments, userinfo, encoded path separators, and directory-only paths are refused when a profile revision is created or edited (`resolveProviderUpstreamUrl` in `packages/contracts/src/model-provider-registry.ts`); private IPv4/IPv6, loopback, link-local, AWS metadata (`169.254.169.254`), and IPv6 forms that embed or translate IPv4 (IPv4-mapped and -compatible, SIIT, NAT64, 6to4, Teredo) are refused as address literals at gateway apply-time and as resolved addresses, which are pinned, at request socket connection (`isUnsafeAddress` in `apps/model-gateway/src/config.ts`), and redirects are not followed. Revisions stored before that create/edit check keep applying unchanged and meet it on their next edit.
- **Bounded Model Requests:** Each agent model request must stay within what the gateway can meter and what the workspace's network profile allows. The gateway never asks the provider to fetch or run anything for the agent, so it refuses: any tool type other than the caller-executed `function` and `custom` tools; the fields `plugins` and `web_search_options` on every path; stored Responses context (`previous_response_id`, `conversation`, an object-valued `prompt`); on the Anthropic Messages route, any typed tool (only client tools with a name and no type, or `custom`), and the `mcp_servers` and `container` fields; and any image, audio, video, file, or document part that names a provider file ID or a URL other than a `data:` URL. A provider-hosted web search, code interpreter, or remote MCP tool, or a remote media URL the provider downloads, would let an agent in a `network-none` workspace reach the network or remote MCP servers through the provider, and stored context or files would add tokens the per-request reservation cannot bound. Each refusal is a `400 invalid_model_request` that names the refused field, tool type, or media part type and field. Media carried inline as a `data:` URL or base64 stays allowed and is reserved with a per-part surcharge; an agent can still inline content it has read itself, within its own workspace's network profile. The rules are in [`apps/model-gateway/src/budget.ts`](../../apps/model-gateway/src/budget.ts).
- **Connection Verification Boundary:** `model_connection_verify` runs in the runner, the only service that can decrypt a provider key, and only for an `ACTIVE` credential the requesting principal owns. Requests go through the pinned provider client in [`apps/runner/src/model-provider-http.ts`](../../apps/runner/src/model-provider-http.ts): each registry provider only to its own hosts (a custom provider only to its upstream's own public host), NAT64/6to4 and other private or reserved addresses refused, the address checked and pinned per connection, no redirects, and one deadline that includes name resolution plus a response size bound. Checks are rate limited per principal and audited as `model_connection.verified` with the actor (`dashboard` or `mcp`), the outcome, target kind and ID, credential ID and key version, model, API mode, elapsed time, and token counts; the key is never recorded. A draft check from the Dashboard for a Custom credential sends the key to the submitted HTTPS upstream, the same trust the owner extends when saving a profile with that upstream; this is an accepted owner decision. Over MCP that decision is narrowed: a draft check may use only an upstream the principal's profiles on that credential already use (see Model Setup over MCP below). For a provider whose registry entry names a session header (OpenCode Go's `x-opencode-session`), every request of one check carries that header with one random id generated for that check. Result messages are provider text with the key and key-like fragments removed, a rejected key gets fixed wording, and request headers are never echoed. A draft result can be kept on the profile revision a later save creates, but the browser never supplies the result: the runner holds it in memory behind a random, principal-bound, single-use, short-lived reference and attaches it only when the save's credential, key version, model, API mode, and resolved upstream all match. The owner is [`apps/runner/src/model-verification/`](../../apps/runner/src/model-verification).
- **Provider Session Header:** A registry provider may name a session header that its docs ask clients to send (OpenCode Go asks for `x-opencode-session`). The runner exports the name with the credential in the gateway snapshot, and the gateway accepts it only if it is a lowercase header name outside the headers it sets itself and the hop-by-hop, framing, encoding, proxy, and cookie headers; otherwise the whole snapshot is rejected. The header value is always the calling agent's id, never snapshot data. That id is random and not a secret, but it is stable for one agent, so for OpenCode Go the gateway now sends it to `opencode.ai` by default; before, only an operator who set `MODEL_GATEWAY_SESSION_HEADER` sent any agent id upstream. The variable remains the fallback for every provider without its own header. The owners are `assertSessionHeaderName` in [`apps/model-gateway/src/config.ts`](../../apps/model-gateway/src/config.ts) and the snapshot handling in [`apps/model-gateway/src/control.ts`](../../apps/model-gateway/src/control.ts).
- **Provider Response Headers:** The gateway answers the agent with its own headers, not the provider's: a content type reduced to JSON, event stream or binary, fixed no-store and nosniff headers, its request id and, on a provider `429` or `503`, a `Retry-After` that is a plain number of seconds (sent without leading zeros) or an IMF-fixdate HTTP date naming a real instant, so the agent's runtime can wait as the provider asked. Any other provider header, and a `Retry-After` in any other form or on another status, is dropped. The owner is `forwardableRetryAfter` in [`apps/model-gateway/src/upstream.ts`](../../apps/model-gateway/src/upstream.ts); the evidence is `apps/model-gateway/test/model-gateway.test.ts`.
- **Retry Marker and Spend:** Every gateway error response carries its own `x-should-retry` (a provider's is never forwarded): `true` only for a provider `429`, `502` or `503` and for a provider connection that failed before any response, `false` for every gateway refusal, including a lease budget refusal (a budget `429` stays a budget error), and for any other provider status. The agent runtimes retry only at the provider-request layer, which re-sends a request whose failure arrived before any response body, so a retry never repeats streamed output or a tool call; the turn-level retry that would re-run a partly streamed turn stays off. Each attempt is a separate gateway request that reserves and settles against the same lease (a failed attempt keeps its whole reservation), so retries are counted once each and never pass the hard spend limits, and the retry waits of each model request stay within half of the agent deadline (a bound per request, not for the whole run), which still ends the run. Owners: `isRetryableTransportFailure` in [`apps/model-gateway/src/gateway.ts`](../../apps/model-gateway/src/gateway.ts), `RETRYABLE_UPSTREAM_STATUSES` in [`apps/model-gateway/src/upstream.ts`](../../apps/model-gateway/src/upstream.ts) and [`apps/agent-runtime/src/session-policy.ts`](../../apps/agent-runtime/src/session-policy.ts); evidence: `apps/model-gateway/test/model-gateway.test.ts`, `apps/agent-runtime/test/provider-retry.test.ts`.
- **Model Window and Compaction Spend:** The model window the runner puts in an agent's start record never promises more input than the gateway accepts for one request: the gateway estimates input as one token per request byte, so the window's input share is the smaller of the profile's per-request input bound and the agent's lease input budget divided by four bytes per token, and the output cap is bounded by the lease's and the profile's output limits. The cached model catalog (read without any provider request) can only narrow the window to the model's own limits; an unknown model or an unreadable catalog leaves the profile and budget bound in place. Auto-compaction in both agent runtimes summarises older turns at three quarters of that input room. The summarising call goes through the same model gateway and lease as every other model request, so it is reserved, charged and refused against the same hard spend limits, and its usage is reported with the run's usage; a budget refusal of a summary is the ordinary `LIMIT_EXCEEDED`. The durable runtime's background compaction stays off, so no compaction request runs beside the turn it belongs to. Owners: [`apps/runner/src/agent-model-window.ts`](../../apps/runner/src/agent-model-window.ts) and `compactionPolicy` in [`apps/agent-runtime/src/session-policy.ts`](../../apps/agent-runtime/src/session-policy.ts); evidence: `apps/runner/test/agent-model-window.test.ts`, `apps/agent-runtime/test/auto-compaction.test.ts`.
- **Thinking and Image Spend:** A model profile's thinking level and image input are opt-in and default off. Reasoning tokens are reported by the provider as output and charged by the model gateway against the lease's output and cost limits, so thinking can never spend past the hard budget; the runtime asks for reasoning only when the profile opts in. Image input reaches an agent only when the profile opts in and the cached catalog reports vision for the model; otherwise the runtime blocks images. No agent tool returns images yet, so the opt-in has no effect today. The gateway reserves `MEDIA_PART_RESERVE_TOKENS` of input for every media part before the request, so an image is charged against the same lease. Owners: `startRecord` in [`apps/runner/src/agent-manager.ts`](../../apps/runner/src/agent-manager.ts), [`apps/agent-runtime/src/pi-session.ts`](../../apps/agent-runtime/src/pi-session.ts), [`apps/model-gateway/src/budget.ts`](../../apps/model-gateway/src/budget.ts); evidence: `apps/runner/test/agent-manager.test.ts`, `apps/agent-runtime/test/model-options.test.ts`.
- **Lease Heartbeat and the Wall TTL:** Live work (a running agent, task, operation or terminal, or a shell or session used within the idle TTL; an abandoned one stops counting) refreshes a workspace's idle lease on every reaper pass, through the same activity refresh a tool call makes. The refresh is capped at `hardExpiresAt` and never writes it, so the hard wall TTL still ends a busy workspace and keeps its executor bounded in time; nothing else is extended. Owner: `heartbeatLiveWork` in [`apps/runner/src/workspace-service.ts`](../../apps/runner/src/workspace-service.ts); evidence: `apps/runner/test/workspace-lease-heartbeat.test.ts`.
- **Emergency Checkpoint Contents:** The pre-expiry, expiry and drain checkpoint is an allowlist, not a copy of the checkout: only tracked changes and untracked files that Git does not ignore, as a patch built by the worker inside the executor or an offline (`--network none`), read-only, unprivileged helper, so no repository-controlled Git runs in the runner. No repository-controlled program runs in the worker either: external diff drivers, text conversion, hooks and fsmonitor are off, every configured filter driver gets empty `clean`, `smudge` and `process` commands and `required=false`, attributes come from the empty tree with no attributes file, and the real index is never changed. Paths with a `.git` segment, credential-shaped names (including cloud, cluster and registry stores such as kubeconfig, `*.tfstate` and `.docker/config.json`), binary and non-UTF-8 files, files over the per-file cap and anything past the total cap or time budget are skipped and listed by name only. The total cap also keeps the worker response within the output cap the runner reads it under, so a large change set loses files, never the whole capture. The worker never reads the environment into the patch, symbolic links are recorded as links (never followed), and the workspace secret redactor scrubs the patch and the listed names before the artifact is stored under the principal's artifact quota. The wall TTL is not extended for it: the capture runs beside the reaper, and a deadline that passes first is handled by a single capture from the retained checkout after expiry. A graceful runner stop adds a bounded best-effort `drain` capture for workspaces with a running executor; it and any wall-TTL capture still running share one time budget and one abort signal, so the stop stays within the shutdown grace, and a drain patch identical to the latest stored checkpoint (compared by SHA-256) is not stored again. Owners: [`apps/runner/src/workspace-checkpoint.ts`](../../apps/runner/src/workspace-checkpoint.ts), `workspaceCheckpoint` in [`worker/harness-worker.mjs`](../../worker/harness-worker.mjs); evidence: `apps/runner/test/worker-checkpoint.test.ts`, `apps/runner/test/workspace-emergency-checkpoint.test.ts`, `apps/runner/test/workspace-checkpoint-output-cap.test.ts`.
- **Profile Change Guard and Audit:** A profile create or update can be checked without writing it: `model_profile_validate` (Dashboard route `POST /api/v1/agent-model-profiles/validate`) runs the same runner-side plan step as the save, so the dry run refuses exactly what the save refuses and reports the revision the save would write, without sending any provider request or consuming a draft verification reference. It also reports the changes that widen what an agent may spend, use, or reach: a move to another credential, raised limits, prices lowered below what the gateway would charge today (unless the runner matched the new price against a catalog), override prices carried to another model or credential, proxy operations outside the current set, and a custom upstream that no revision of an existing profile on that credential uses (superseded revisions still count, so a URL the owner once saved stays bound until its profile is deleted). An update whose current revision cannot be read fails closed and reports every escalation the new revision carries. Dashboard saves are the owner acting directly and are not blocked by these findings. Every profile create, update, activation, disable, and delete is audited in the same transaction as the change as `model_profile.<action>` with the actor, status, credential, provider, model, API mode, limits, and price source; the `model_profile.change_refused` event records an MCP save the guard refused. A save plans its revision under its transaction's write lock and commits exactly that plan, so a check run on the plan sees what is written. Prices, URL paths, and keys are never recorded, and a custom upstream is named by its host only. The classifier is [`apps/runner/src/model-profile-guard.ts`](../../apps/runner/src/model-profile-guard.ts); the plan and write steps are in [`apps/runner/src/model-profile-state-repository.ts`](../../apps/runner/src/model-profile-state-repository.ts).
- **Model Setup over MCP:** The public `model_*` tools let an MCP client, which may act on instructions from repository content or a model, prepare profiles without gaining the owner's spending or key-routing authority. They run in the runner on the Dashboard's control service, scoped to the calling principal, and no tool creates, reads, or rotates a key, activates, disables, or deletes a profile, refreshes the catalog, or changes a spend policy (`packages/contracts/test/internal-runner-api.test.ts` keeps those operations internal). A created profile is always saved `DISABLED`, so the gateway serves nothing an MCP client saved until the owner activates it. Every escalation the Profile Change Guard reports refuses an MCP create or update inside the save's transaction with `OWNER_APPROVAL_REQUIRED`, whatever the profile's status; the transaction rolls back, and the refusal is audited afterwards as `model_profile.change_refused` with the actor `mcp`. An update that moves a profile to another credential (`credential_changed`) is refused even with catalog prices, so nothing over MCP can redirect a profile's spend to another provider account. A create has no approved baseline to compare with, so only an unbound Custom upstream can refuse it: its limits, override prices, and proxy operations are whatever the client chose. Activating it on the Dashboard approves that whole MCP-authored revision, so the owner reviews its limits, prices, and proxy operations before **Activate**. A draft `model_connection_verify` naming a Custom upstream that no profile of the principal on that credential uses is refused before any request, audited as `model_connection.refused`, so an MCP client cannot send a stored key to a new host. Every result, including a replay, is parsed against its strict schema before it leaves the runner. The idempotency records (keyed by principal, tool, and key, with a SHA-256 input fingerprint, kept 24 hours) hold the saved profile's metadata, which carries no key. The owners are `executeModelTool` in [`apps/runner/src/dashboard-control-service.ts`](../../apps/runner/src/dashboard-control-service.ts), [`apps/runner/src/model-tool-operations.ts`](../../apps/runner/src/model-tool-operations.ts), and [`apps/runner/src/model-tool-idempotency.ts`](../../apps/runner/src/model-tool-idempotency.ts); the evidence is `apps/runner/test/model-tool-operations.test.ts` and `test/integration/mcp-model-tools-http.test.ts`.
- **Read-only Owner Injection:** Toolkits selected under `owner` scope are projected to `/job/toolkit-projection/owner-skills/` and mounted read-only at `/opt/cloud-harness/owner-skills:ro`, keeping `git status --porcelain` 100% clean.
