---
title: Security & Threat Model
description: Security boundaries, trust domains, and isolation mechanisms in Cloud Harness MCP.
---

# Security & Threat Model

## Intended Trust Model

Cloud Harness MCP is intentionally a **private, single-owner remote coding harness**. It allows arbitrary repository-controlled execution inside a constrained executor, but it is **not a hostile multi-tenant sandbox**.

## Defensive Layers

### 1. Ingress & Control Plane Isolation

- The Ingress Proxy is the only service bound to external loopback.
- The API and Runner never publish host ports directly.
- The API has no access to the Docker socket or host filesystem mounts.
- **Webhook automations** (off unless `AUTOMATIONS_ENABLED`) add the one public route without a bearer or Access login, `/integrations/webhooks/<provider>/<connectionId>`, because GitHub, Linear, Jira, and custom senders cannot sign in. Each delivery must carry a valid HMAC signature for that connection's secret, checked by the runner over the exact received bytes, and Linear, Jira, and custom deliveries must also be recent; failures all return the same `401`. The route only accepts deliveries: rule and run management is never reachable through it. A matching rule runs a read-only agent in a fresh no-network workspace on a repository the rule names, and webhook text reaches it only as fenced untrusted data. Linear and Jira credentials for posting comments stay sealed in the runner and never reach a workspace. See [Automations](/dashboard/automations).

#### Public authentication: Cloudflare Access Managed OAuth

On a `cloudflare-access` instance, such as the owner deployment at `https://harness.zuey.me/mcp`, Cloudflare Access with Managed OAuth is both the OAuth authorization server your AI client talks to and the public protection layer in front of Cloud Harness. GitHub and Google only sign you in to Access; Cloud Harness trusts the signed assertion Access forwards, never your client's token, and Access gains no Docker, runner, or workspace authority. The static API-key lane at `https://api.harness.zuey.me/mcp` is separate and not interchangeable. The sequence and verification details live in the [repository security model](https://github.com/bestagentkits/cloud-harness-mcp/blob/main/docs/security-model.md#inbound-mcp-oauth-cloudflare-access-is-the-authorization-server); per-lane setup is on [Connecting MCP Clients](/connect).

### 2. Executor Confinement & Hardening

- **Non-Root User:** Containers execute as UID 10001 (`harness`).
- **Hardened Standard Mode:** Standard executors strictly maintain `--read-only`, `--cap-drop ALL`, and `--security-opt no-new-privileges`.
- **3-Zone Storage Partitioning:** Ephemeral secrets/config in RAM tmpfs (`/tmp/cloud-harness-home`), persistent user-space toolchains in `/opt/user-tools` & `/var/cache/harness`, and clean Git checkout in `/workspace`.
- **No Docker Authority:** No socket mount or host filesystem access.
- **Dashboard Terminal:** The [Terminal](/dashboard/terminal) opens a shell inside this same executor, as the same user and under the same limits; it never runs on the host or in the harness services. It is reachable only through the authenticated dashboard, is not an MCP tool, and its audit records only open and close, never keystrokes or output.
- **Network Egress On by Default (`dependency-access`):** Workspace executors have outbound network access by default, so a workspace can reach the GitHub API and the bundled `gh` CLI. `dependency-access` permits only public DNS and TCP 80/443 while an attested Linux host firewall blocks loopback-to-host, Docker/control-plane, RFC 1918, link-local, and cloud-metadata ranges. It fails closed if attestation is unavailable and still permits public exfiltration. `network-none` blocks all egress and is the per-workspace or instance-wide opt-out.

### 3. Privileged Execution & Operator Grants

- Privileged (`sudo`/root) commands are treated as an explicit threat model weakening and are supported in **Cloudflare Access** mode only.
- Running with `privileged: true` requires an operator approval grant (`PRIVILEGE_APPROVAL_REQUIRED`), single-use, 60s TTL, bound to command and working directory hash.
- Approval is performed by authenticated operators via the Dashboard control plane (`/api/v1/privilege-grants`). MCP clients cannot self-approve. The [Approvals](/dashboard/approvals) page shows each grant's real status and offers a decision only for an unexpired pending grant.
- Approved privileged commands run in isolated ephemeral containers with root cleanup normalizers.
- The `bash` tool has no privileged mode; privileged commands stay on `exec_run`. Its `toolbox` target (off unless the operator sets `PACKAGES_ENABLED=true`) runs each command in a fresh, hardened, no-network container with no checkout, mounts, or secrets. The runner removes it by exact name and verifies the removal; an in-container deadline and a periodic sweep cover a runner that dies mid-command, and `TOOLBOX_MAX_CONCURRENT` caps how many run at once.
- Managed packages (`packages_*`, off unless `PACKAGES_ENABLED=true`) are built in a short-lived hardened container whose only network is the provisioning proxy. That proxy is shared with toolkit acquisition, so a builder reaches the registry hosts the operator lists in `PACKAGES_PROXY_HOSTS` plus the proxy's built-in Git and toolkit hosts. The builder gets no secrets or tokens. Planning runs no package code: uv installs pre-built wheels only and npm lifecycle scripts are off by default. Each release is tree-verified and launch-checked with no network before it is published. Releases are mounted read-only at `/opt/chm-packages/<releaseId>`. With `PACKAGES_APPROVAL_MODE=required`, every apply needs a Dashboard approval bound to the exact plan digest. A package still runs with full workspace authority, so approve only packages you would run in a workspace yourself.

- Capability presets (`research`, `safe-coding`, `ship-pr`, `full-autonomy`) are bound only by the owner on the Global or a Project agent policy, and binding, raising or removing one is a weakening the owner confirms on save. A preset is a ceiling: the policy gate denies any class it does not admit, a non-read-only command under `research`, and any change to CI definitions or secret files. An `agent_spawn` may ask for a preset at or below the bound one and is refused above it; prompts, repository files and webhook payloads cannot name a preset, project or policy revision. A preset agent's edits, commands, Git reads and mission operations (`mission_spawn`, `mission_status`) go through the same runner broker as coding automations, with a receipt per action, the pinned policy revisions, the workspace generation, budgets and the coding kill switch. See [Agent policies](/dashboard/agent-policies#capability-presets).
- A mission orchestrator agent can spawn only children of its own mission through `mission_spawn`: the runner forces itself as the parent along with its profile and runtime, narrows the child to it (including its admitted project recipes, and with no dependency install of its own), reserves it from the same mission pool and caps the depth below the root. The policy gate decides `mission_spawn` as a read, so you control orchestration by not granting `mission_spawn` when you spawn the agent, not through a policy action rule. `mission_status` sees only its own mission. There is no agent operation that verifies, ships or remediates a mission; `agent_verify` stays an owner tool.
- A remediation run (`agent_spawn.remediate`, behind `AGENT_REMEDIATION_ENABLED`) can update only the `agent/` branch that the named ship run created and opened its pull request from. The runner proves this from its own record of that run, never from a branch name, a CI log or a review comment. The update is its own policy class (`update_branch`), and it re-runs the verify command. The push is a compare-and-swap from the commit the runner last pushed, never a force push, and it is a fast-forward of that commit. Attempts per pull request are bounded and counted durably, one run holds the branch at a time, and turning the flag off stops running remediation runs before they push.
- Project launch defaults (`workspace_open({ projectId })`, `agent_spawn({ projectId })`) are written only by the owner on the Dashboard. Pinning an environment there is an explicit authorization recorded in the audit log, and a launch with an unconfirmed or stale pin fails. A caller can only narrow the defaults, never name another repository or environment, widen the network or raise the preset, and the preset is still checked against the agent policy. Project and repository knowledge reaches agents as a bounded, redacted block marked as untrusted reference data, and post-run suggestions become knowledge only when the owner accepts them. Knowledge copies of legacy memory notes have secret values removed before they are stored, and the owner-initiated copy never edits or deletes a note. See [Projects](/dashboard/projects).

- The optional Decision Plane (off unless the operator sets `DECISION_PLANE_PURPOSES` and the owner stored a TypeSafe key) is advisory only. It can reorder MCP gateway search results that permission filtering already allowed, add a `data.diagnosis` hint to a generic GitHub failure, and, when the global agent policy enables its advisor, let a routine **Advisor or approval** agent action run without approval (it receives only a summary of counts and categories, and any failure keeps the action with you or denies it), and reorder a bounded list of context candidates by relevance to a task (it can only reorder what it was offered, and any failure keeps the original order; the `autonomous` profile leaves this one off). It never changes an error code, retries, lowers a deny or a required approval, or grants access on its own. Before anything is sent, secrets are redacted fail-closed: if redaction cannot complete, nothing leaves. Each decision leaves one audit row without prompt text. `TYPESAFE_EGRESS=off` stops it instance-wide.

### 4. Credential Safety

- Private clone, push, and GitHub CLI operations use short-lived GitHub App tokens passed exclusively over `stdin` into ephemeral helpers.
- When no GitHub App token is available, an operator-supplied `GH_TOKEN`/`GITHUB_TOKEN` fallback is used instead: the runner environment credential (owner-bearer mode only), then the requesting principal's global runtime secret. The fallback is also passed only over `stdin`.
- In `cloudflare-access` and `oidc` modes a member can connect their own GitHub user instead (Dashboard → **Integrations → GitHub → GitHub user**). While it is connected and the repository owner has an App installation that user can reach, the user's token is the credential and its outcome is final: a refusal never switches to an App token, a secret, or the runner environment. A revoked authorization answers `GITHUB_USER_AUTHORIZATION_REQUIRED` rather than falling back to a secret; only an explicit Disconnect re-enables the fallback. The token pair is encrypted in the runner with the secret keyring, renewed ahead of expiry, and never returned to a browser, result, audit entry, or log. Residual risk: one saved authorization spans every repository the App is installed on and the user can access, for up to 8 hours per token, and GitHub offers no documented way to narrow it per call. See [Connect your GitHub user](/dashboard/github#connect-your-github-user).
- Credentials reach a helper only over `stdin`. The GitHub CLI helper exports `GH_TOKEN` inside its own process for the length of the call; it is never in the executor, the container's launch environment, `docker inspect`, or any client surface.
- The optional Cloudflare API token that lets Dashboard Settings manage MCP OAuth session lifetimes is runner-only: the API, ingress, browser, and workspace executors never receive it. Scope it to one account with **Access: Apps and Policies Write** (or **Read**).
- Tokens are never stored in configuration files, MCP results, audit payloads, or repository commit history. The one documented exception is an operator-created GitHub runtime secret, which is deliberately injected into executor environments to authenticate the workspace `gh` CLI. Because egress is the default posture, repository-controlled code can exfiltrate such a credential; prefer a fine-grained token scoped to the repositories the workspace needs, or keep the instance or workspace on `network-none`.

### 5. Secrets Management & Ingest-Time Redaction

- **Write-Only At Rest:** Global and project environment secrets are encrypted at rest with AES-256-GCM via the runner-held keyring (`SECRET_KEYRING_FILE`). Secret values and ciphertext are never returned over MCP or dashboard APIs.
- **Scope Precedence:** Active global `runtime` secrets are automatically inherited by remote Docker workspaces; `runtime` environment secrets override colliding global keys when explicitly injected with `confirmEnvironmentInjection: true`.
- **Stream & Output Redactor:** Streaming task, shell, session, and Dashboard Terminal output chunks are sanitized across stream boundaries to `[REDACTED_SECRET: <NAME>]` before retained buffering, while synchronous `exec_run` command outputs and error messages are sanitized after capture before return.

### 6. Toolkit Provisioning Firewall & Content-Addressed Storage

- **Internal Network Containment:** All toolkit clone helpers run attached strictly to an `internal: true` network with no default gateway. Raw TCP sockets fail at the kernel level (`ENETUNREACH`).
- **Dual-Homed Provisioning Proxy:** All helper outbound traffic traverses `provisioning-proxy:3128`, enforcing DNS allowlists for approved Git hosts and blocking private subnets, loopback, and cloud metadata (`169.254.169.254`).
- **Content-Addressed Storage (CAS):** Pinned bundles are verified with full-tree SHA-256 digests and published atomically with `fsync` ordering to `TOOLKIT_CACHE_ROOT`.

### 7. Skill Tiers & Execution Isolation

- **Built-in & Owner Tiers (`/opt/cloud-harness/skills:ro`, `/opt/cloud-harness/owner-skills:ro`):** Mounted read-only (`:ro`) at the container engine boundary, preventing in-container modification.
- **Workspace & Repository Tiers (`/workspace/.cloud-harness/skills`, `/workspace/.agents/skills`):** Reside within the mutable repository checkout. Execution creates a snapshot under `/tmp/cloud-harness-exec/<runId>` and validates the full-tree bundle digest before execution to detect unintentional filesystem race conditions.
- **Skills over MCP:** The native `skills/*` extension serves only `built-in` skills and the authenticated user's own library skills. Every file is hashed from the bytes on disk, symlinked or special files make a skill unservable, and a read whose bytes no longer match the manifest fails. Served content is untrusted input; reading it never activates a skill or runs a script.
