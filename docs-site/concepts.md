---
title: Concepts & Glossary
description: Essential domain concepts, terminology, and invariants in Cloud Harness MCP.
---

# Concepts & Glossary

## Core Concepts

### Workspace
A bounded, temporary working directory created on the host filesystem at `/var/lib/cloud-harness/jobs/<workspaceId>/repo`. A workspace hosts a clean clone of the target Git repository and is mounted exclusively into a single executor container.

### Multi-Repository Workspace
A workspace opened with a `repositories` list instead of one `repositoryUrl`. Each entry gets an `alias` and its own independent checkout under `repos/<alias>/` in the same workspace, so all checkouts share one executor, lease, and owner, and a build can use them side by side. Pass `repositoryId` (the alias or the `repo_` id from `workspace_repos_list`) to pick a checkout: Git, worktree, finalize, recovery-export, and GitHub tools require it, while file, search, and command tools without it work from the workspace root. An entry opened with `access: "read-only"` refuses pushes and GitHub write actions, but it is not isolation: commands in the workspace can still change its files. `workspace_repo_add` clones one more repository into the open workspace and `workspace_repo_remove` removes a checkout that has no unsaved work and nothing running in it. Search tools take `scope: "all"` to search every checkout at once, attributing each result to its repository. Repository guidance (`workspace_context`), skills, hooks, and repository-scoped memories come from the checkout you select, or from the primary repository when you name none, and the result names the repository that answered; guidance from several repositories is never merged. Running a skill or hook, or activating hooks, needs `repositoryId`, and an activation only applies to commits and checkouts in that repository. `agent_spawn` takes `repositoryId` to give the agent that repository's guidance. The instance limit is `MAX_WORKSPACE_REPOSITORIES` (default 5). Local stdio servers do not support it.

### Project Launch Defaults
A Project can hold owner-set launch defaults: repositories, a confirmed environment pin, network profile, skill sets and toolkits, the capability preset, model profile, ship recipe, owner-approved task recipes, and knowledge settings. `workspace_open({ projectId })` or `agent_spawn({ projectId, prompt, idempotencyKey })` launches from them in one call, and every per-call field may only narrow them; a widening is refused as `FORBIDDEN`. Agents of a project workspace receive the project knowledge as a bounded, redacted, untrusted-reference block, and notable runs leave a suggestion the owner can save as project knowledge. Defaults are edited only on the [Projects](/dashboard/projects) page.

### Coordinated Finalize
`workspace_repos_finalize` commits, pushes, and optionally opens a pull request in several checkouts of a multi-repository workspace, one repository at a time in the order you list them. It is not atomic: when a step fails, earlier pushes and pull requests stay, later steps are skipped unless `continueOnFailure` is set, and the result's `status` is `partial` or `failed` with `ok: false`. Each repository's outcome is recorded, so calling again with the same idempotency key and input retries only the steps that did not succeed, without committing or pushing twice.

### Executor
The Docker container (`cloud-harness-executor:local`) executing repository commands on behalf of the workspace. It runs with UID/GID 10001 (`harness`), preserves strict hardening (`--read-only`, `--cap-drop ALL`, `--security-opt no-new-privileges`), operates across 3 partitioned storage zones (`/tmp/cloud-harness-home` RAM tmpfs, `/opt/user-tools` & `/var/cache/harness`, `/workspace`), has no Docker socket, lacks host mount access, and is isolated by network namespaces.
### Runner
The trusted central daemon (`apps/runner`) responsible for Docker container lifecycle, SQLite state persistence, GitHub App token brokerage, and audit recording. It is not exposed to the public Internet.

### Principal
The authenticated identity invoking MCP tools.
- In **Managed OAuth** mode, the principal is identified by Cloudflare Access claims (`sub`, `email`).
- In **Static API Key** mode, the principal is identified by the API key record created in the dashboard.
Workspaces are strictly isolated between different principals. A single principal may hold several concurrent workspaces at once, up to the instance's configured `MAX_ACTIVE_WORKSPACES_PER_OWNER` limit (default 3, `1` restores single-workspace behaviour). Each is addressed by its own opaque `workspaceId`, and once more than one workspace is counted every operation except `workspace_list` must carry that id (or a `workspace_set_active` preference) to avoid a `CONFLICT` ambiguity error.

### Idempotency Key
A unique client-generated string (8–128 characters) passed to mutating lifecycle operations such as `workspace_open`. If network connectivity drops, sending the same idempotency key recovers the existing workspace without repeating the clone operation.

### Time-To-Live (TTL)
Every workspace enforces two hard lifetime boundaries:
1. **Wall TTL (default 900s / 15 min):** The maximum total duration a workspace may exist before automatic termination.
2. **Idle TTL (default 300s / 5 min):** The maximum period without workspace activity before the workspace expires. A running agent, task or terminal, or a shell or session you used within the idle TTL, counts as activity, so a busy workspace does not idle out; it still ends at its wall TTL. A shell or session left open but unused does not keep it alive.

Shortly before the wall TTL, uncommitted work is saved as an [emergency checkpoint](/dashboard/artifacts#emergency-checkpoints) artifact. An expired workspace loses its container but stays `EXPIRED_RECOVERABLE` for a **recoverable grace** (default 3600s / 60 min), during which `workspace_recover` restores it. After the grace the reaper closes it unless it still holds unsaved or unpushed work. Operators can change all three values and the per-principal quota in Dashboard → [Settings](/dashboard/settings#workspace-limits-lifecycle); each workspace keeps the values it was opened with.

### Artifact
Output files generated during workspace execution (logs, test reports, build outputs) that exceed inline MCP message bounds or need to survive container termination. Managed under `/var/lib/cloud-harness/artifacts`.

### Sibling Git Transfer Helper
An ephemeral container spawned by the Runner to handle `git_fetch`, `git_pull`, and `git_push`. It mounts the workspace repository as a sibling, receives a 10-minute GitHub App installation token via `stdin`, talks only to `github.com`, and is immediately destroyed.

### Context Manifest & Provenance
A bounded, vendor-neutral overview of allowlisted instruction files (such as `AGENTS.md`, `CLAUDE.md`, `REVIEW.md`, `DESIGN.md`, and client rule directories), language manifests, and test declarations produced by `workspace_context`. Every item carries immutable provenance (`source`, `trust`, `mutableBy`, `contentSha256`, `discoveredAt`) stamped by the trusted Runner:
- `built-in`: release-packaged built-ins (`trust: trusted-control-plane`, `mutableBy: release`)
- `owner`: runner-managed principal catalog (`trust: owner-controlled`, `mutableBy: owner`)
- `workspace`: workspace-managed tools overlay (`trust: untrusted-executor`, `mutableBy: workspace-process`)
- `repository`: checkout files (`trust: untrusted-executor`, `mutableBy: repository-commit`)

### Repository Guidance Bootstrap
Agents started with `agent_spawn` receive the workspace's applicable instruction files automatically, in a delimited `untrusted-executor` block ahead of the caller's verbatim task. `repositoryContext` picks the guidance family (`codex` when omitted, `claude`, `cursor`, `aider`, `all`, or `none` to send the task alone). `workspace_open` returns a content-free `repositoryContext` summary, and `workspace_context` marks each instruction file `activeForClient` with an `inactiveReason` using the same selection, so external clients see what a managed agent would receive. Client configuration such as `.aider.conf.yml` is listed but never injected.

### Agents on Dependency-Access Workspaces
`agent_spawn` works on both network profiles, and an agent never gets network access. On a `network-none` workspace its tools run in the executor. On a `dependency-access` workspace the runner first installs the checkout's `package-lock.json` (registry tarballs with sha512 integrity only, `npm ci --ignore-scripts`, in a one-shot helper that gets no secret and installs from a staged copy of `package.json` and the lockfile, so the repository's `.npmrc` is not read; a checkout with `npm-shrinkwrap.json` is refused), then runs every agent tool call in a separate network-disabled sandbox on the same checkout, with no runtime secret, read-only user tools, and a private cache. `dependencyBootstrap` picks `auto` (the default: install when a lockfile exists), `lockfile` (require one) or `none`. A failed attestation, a refused lockfile or a failed install fails the agent before it starts, never silently downgrading. While another agent of the workspace is running, a new spawn reuses the install in place, and the sandbox is removed when the workspace's last agent ends. The `dependency_bootstrap` event in `agent_logs` records what happened. See [`agent_spawn`](/reference/tools#agent-spawn).

### Persisted Agent Sessions
When the operator sets `AGENT_SESSION_PERSISTENCE_ENABLED=true` (off by default), the runner keeps each new agent's conversation in its own state store, never in the agent container. Once an agent ends and `agent_status` reports `session.continuable`, `agent_spawn` with `continueFrom` starts a *new* agent (its own ID, container, lease, and budget) on the same model profile that first replays that conversation and then receives the new `prompt`. A run is never resumed in place (`run.resumable` is always `false`), each agent can be continued once, and closing the workspace or the retention window deletes the stored sessions. A continuation never repeats the earlier run's workspace edits: the runner keeps a receipt per proxied tool call, a repeated call gets the recorded result, and a call the earlier run left unanswered is closed with its settled outcome. A lost mutation is judged from workspace state and never issued again; one it cannot prove either way reaches the agent as `EFFECT_UNKNOWN`, so inspect the named paths before asking for the work again. Every agent of one continuation chain reports the same `sessionId` in `agent_status`, and its `continuity` object states separately whether the session is persisted, whether it can be continued, whether a continuation would resume unfinished work, and whether the attempt itself could be recovered in place (never, today). See [`agent_spawn`](/reference/tools#agent-spawn) and the [environment variables](/reference/environment-variables).

### Agent Missions and Verification
When the operator sets `AGENT_AUTONOMY_ENABLED=true`, `agent_spawn` with `mission` makes a root agent a mission. Every agent of its lineage reserves its full caps out of one shared pool: cost, input and output tokens, a wall-clock deadline, and a limit on concurrent children. A child can never get more operations, budget or preset than its parent, and a child that names no preset inherits its parent's. Children spawned with `isolation: "worktree"` each work in their own linked worktree and branch, so parallel edits do not collide. The worktree is not a sandbox: every agent still runs in the same executor. When the agents finish, `agent_verify` runs the runner-side verifier:
1. It checks the pending changes and refuses to commit credential-like files or `.worktrees/` paths.
2. It commits the checkout, then merges each succeeded child's branch in a fixed order onto the checkout's current branch. A conflict is reported, never overwritten.
3. It checks the changed paths and runs the owner-pinned recipes of the Definition of Done.

Only a passing verification keeps those commits. Any other outcome resets the branch to its head before verification and leaves the files in the working tree.

Only a passing verification makes `agent_result` report `VERIFIED`, never the agent's own claim. With `remediate: true`, a failure with budget left spawns a bounded remediation child. A deterministic stuck-loop guard steers, then stops, any agent that keeps repeating the same failing tool call. See [`agent_verify`](/reference/tools#agent-verify).

A mission member admitted under a capability preset can orchestrate its own mission when its profile lists the brokered `mission_spawn` and `mission_status` operations and its spawn grants them. `mission_spawn` starts a child with only the prompt, tools, budget caps, isolation and preset the agent asks for; the runner makes the caller the parent and admits the child exactly as your own `agent_spawn` would: narrowed to the caller, reserved from the mission pool, under the inherited or a narrower preset, at most three levels below the root. `mission_status` shows the caller's own mission and a redacted view of its members, and nothing else. The runner broker gates and records every call. An agent still cannot verify, ship or remediate: only your `agent_verify` decides the mission.

### Knowledge and Scoped Memories
Knowledge items are principal-isolated reference data in four kinds: `memory` (a fact), `note`, `runbook` (a procedure) and `journal` (a dated entry), in four scopes:
- `owner`: principal-wide, across all workspaces.
- `project`: one Project; agents of its workspaces receive these items at launch.
- `repository`: one repository, keyed by a hash of its URL; `knowledge_*` tools pick it from the workspace's primary checkout or `repositoryId`, and agents of a Project workspace receive the items of their repository at launch.
- `workspace`: one workspace, removed when it is reaped.
Writes use optimistic concurrency via `expectedGeneration` (0 to create). Knowledge is untrusted reference data: it never grants a permission or overrides the task.

The older `memories_*` tools (owner, repository and workspace notes) are deprecated aliases with unchanged answers. Each note they write also gets a redacted knowledge copy, and notes from before state schema v18 are copied automatically when the runner starts (the [Knowledge](/dashboard/knowledge#copying-memory-notes-into-knowledge) page shows anything left). Prefer `knowledge_*` for new work.

### Declarative Lifecycle Hooks
Pre-configured automation commands declared in `.cloud-harness/hooks.json` for named lifecycle events (`on_workspace_open`, `post_checkout`, `pre_commit`, `post_commit`, `manual`). Automatic lifecycle execution requires explicit owner activation (`hooks_activate`) pinned to the manifest SHA-256 digest and runs exclusively inside an unprivileged executor container. Each hook runs for its own manifest `timeoutMs` (100–300,000 ms, default 60,000) unless a `hooks_run` call names a `timeoutMs` of its own.
### Agent Toolkits
Pre-packaged collections of agent skills (e.g. `mattpocock/skills`, `obra/superpowers`, or custom Git repositories) that can be dynamically mounted or staged into a workspace upon creation. Toolkits are resolved across 4 deterministic precedence tiers (`built-in > owner > workspace > repository`). The default `owner` scope mounts toolkits read-only at `/opt/cloud-harness/owner-skills:ro`, keeping `git status` clean.

