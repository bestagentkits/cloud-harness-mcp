---
title: Troubleshooting & Diagnostics
description: Resolution playbooks for common errors, clone issues, and runtime states.
---

# Troubleshooting & Diagnostics

## Common Issues & Fixes

### 1. `docker: No such image: cloud-harness-executor:local`
**Cause:** Local executor image was pruned by a host Docker cleanup or never built.
**Fix:** Rebuild the image from the project root:
```bash
docker compose --profile images build executor-image
```

---

### 2. `repository clone failed: unauthorized`
**Cause:** Attempting to clone a private repository without a valid GitHub App installation.
**Fix:**
1. Open the Operator Dashboard → **Integrations → GitHub**.
2. Click **Connect GitHub App**, install it (or save **Configure** if it is already installed), and authorize with GitHub as the account owner or an organization owner.
3. Ensure the repository URL matches the format `https://github.com/owner/repo.git`.
4. If the dashboard still shows "No GitHub App installation is bound to this identity" after you finish on GitHub, GitHub did not send you back. Set the App's **Setup URL**, **Callback URL**, and **Redirect on update** as described in the [GitHub App guide](/dashboard/github#troubleshooting), then connect again. If the dashboard refuses the connection, its message names whom to sign in to GitHub as.
5. If the error reads `repository clone failed (credential: ...): remote: Write access to repository not granted.` (a GitHub 403), the credential named in parentheses was refused. The value is `github-app`, `github-user`, `principal-global-secret`, `runner-environment`, or `none`; the token is never printed. When that credential is a fallback token (not a GitHub App token or your own `github-user` token, whose refusal is final) and you have a GitHub App installation on the repository owner, the runner reconciles it and retries once with an App token, and adds `GitHub App token unavailable: ...` to the error if the mint failed. Otherwise check the token:
   - `GH_TOKEN` takes priority over `GITHUB_TOKEN`; a wrong `GH_TOKEN` hides a correct `GITHUB_TOKEN`.
   - A fine-grained personal access token covers a single resource owner (your account or one organization) and is refused for repositories of any other owner.
   - A token for an organization that requires approval of fine-grained tokens returns this 403 until an owner approves it.

---

### 3. `workspace expired: TTL exceeded`
**Cause:** The workspace reached its wall-clock lifetime or idle timeout (15 and 5 minutes by default; the operator can change both in Dashboard → [Settings](/dashboard/settings#workspace-limits-lifecycle) for workspaces opened afterwards).
**Fix:** Workspaces are ephemeral by design. While the workspace is `EXPIRED_RECOVERABLE`, `workspace_recover` restores or exports its work. Otherwise re-open a workspace using `workspace_open` with a fresh idempotency key.

If the workspace `error` starts `executor reconciliation failed during startup:`, the workspace did not time out: its executor could not be restarted or rebuilt after a runner restart. Other workspaces are unaffected. During the recoverable grace its checkout is kept, so `workspace_recover` rebuilds the executor once the cause in the message is fixed; afterwards it is auto-closed like any expired workspace.

---

### 4. API Key Denied (`401 Unauthorized`)
**Cause:** Expired key, revoked key, or key used against the Managed OAuth URL instead of the gateway.
**Fix:**
- Ensure the client URL is `https://api.harness.zuey.me/mcp` or, for the MCP Gateway, `https://api.harness.zuey.me/mcp-gateway` (NOT `https://harness.zuey.me/mcp` or `https://harness.zuey.me/mcp-gateway`).
- Verify key validity in the Dashboard under **API Keys**.

---

### 5. OAuth DCR Error (`redirect_uri is not allowed by the account configuration`)
**Cause:** Cloudflare Access Managed OAuth rejected Dynamic Client Registration because the client's callback URL was not allowlisted.
**Fix:**
1. With the Cloudflare API integration in read-write mode, open **Dashboard → [Settings](/dashboard/settings#allowed-redirect-uris) → MCP OAuth sessions → Allowed redirect URIs**, tick the client under **Known clients**, and click **Save redirect URIs**. Otherwise, continue in Cloudflare Zero Trust:
2. Log into [Cloudflare Zero Trust](https://one.dash.cloudflare.com/) → **Access controls** → **Applications**.
3. Edit the application for your MCP hostname → **Advanced settings** → **Managed OAuth**.
4. Add the required callback URLs to **Allowed redirect URIs**:
   - **Claude Desktop:** `https://claude.ai/api/mcp/auth_callback` and `https://claude.com/api/mcp/auth_callback`
   - **Codex App / Native Clients:** Pin `mcp_oauth_callback_port = 3118` in `~/.codex/config.toml` and add `http://127.0.0.1:3118/callback/*`, `http://127.0.0.1:3118/*`, `http://localhost:3118/callback/*`, and `http://localhost:3118/*`.
   - **ChatGPT Web:** `https://chatgpt.com/connector/oauth/*`, `https://chatgpt.com/connector_platform_oauth_redirect`, and `https://chatgpt.com/api/aip/p/oauth/callback`.
   - **Gemini web app:** `https://oauth-redirect.googleusercontent.com/r/*`.

**Gemini still reports that automatic registration failed**, or says you must link the account after you sign in: create a client in **Dashboard → [Settings](/dashboard/settings#connect-gemini) → Connect Gemini** with Gemini's exact redirect URI, and paste its ID and secret into Gemini. A client registered by hand must use `client_secret_post`. See [Gemini web app](/ai-tools/gemini#_3-if-gemini-asks-for-a-client-id-and-secret).

---

### 6. Frequent MCP Sign-out or Re-authentication Prompts in AI Tools
**Cause:** A client on the Managed OAuth lane (`https://harness.zuey.me/mcp`) must sign in again in the browser when its OAuth grant (refresh session) expires. The short access-token lifetime is not the cause: tokens refresh silently while the grant is valid.

**Fix:**
1. **Lengthen the grant:** open **Dashboard → [Settings](/dashboard/settings#mcp-oauth-sessions) → MCP OAuth sessions** and turn on **Stay signed in** (the provider maximum), or choose a longer duration. Keep the access-token lifetime short; a longer token does not reduce sign-ins.
   - If the panel is read-only because no provider integration is configured, set **Grant session duration** in [Cloudflare Zero Trust](https://one.dash.cloudflare.com/) → **Access controls** → **Applications** → the MCP application → **Advanced settings** → **Managed OAuth** instead.
2. **Switch to the Static API Key Gateway (coding tools):**
   - For IDE/CLI coding agents (Claude Code, Cursor, Codex, etc.) that support static headers, generate an API key from the Dashboard at `https://harness.zuey.me/dashboard/api-keys` (configurable for 1 to 3,650 days, approximately 10 years).
   - Configure the tool to connect directly to `https://api.harness.zuey.me/mcp` with `Authorization: Bearer <api-key>` to avoid OAuth sign-in prompts entirely.

---

### 7. Local Stdio: `--workspace path must be absolute` or Directory Error
**Cause:** The `--workspace` argument provided to `cloud-harness-mcp --transport stdio` is relative, does not exist, or points to a regular file instead of a directory.
**Fix:** Provide a valid, existing absolute directory path (e.g. `/home/user/project` or `/mnt/c/Users/user/project` in WSL). Native Windows path formats (like `C:\...`) are unsupported in v1 local stdio mode; run the process inside WSL instead.

---

### 7a. Local `--workspace-config`: startup error, `CONFLICT`, or `UNAVAILABLE`
**Cause and fix:**
- **`failed to load --workspace-config`:** the file has an unknown field, duplicate key, YAML alias, invalid name, or wrong `version`, or a registered path is missing, not a directory, or nested inside another. Fix the named entry and restart.
- **`CONFLICT` asking you to pass `workspaceId`:** more than one folder is registered and the call named none. Call `workspace_list` and pass the `workspaceId` on every call (over stdio, `workspace_set_active` can set a default; the local HTTP endpoint rejects it).
- **Retryable `UNAVAILABLE` or `rootAvailable: false`:** the folder vanished or was replaced since startup, for example a dropped NFS mount. Restore the mount and retry.
- **`local HTTP mode requires MCP_BEARER_TOKEN`:** set a 32-512 character token in `MCP_BEARER_TOKEN` or `MCP_BEARER_TOKEN_FILE`.

See [Several local workspaces from one server](/connect#several-local-workspaces-from-one-server).

---

### 8. ChatGPT: `FORBIDDEN: This conversation does not support developer MCPs`
**Cause:** ChatGPT allows tool discovery, but blocks invocation because the active conversation surface (e.g. Custom GPT, Project chat, Canvas, Mobile app, or temporary chat) or user account restricts draft developer MCPs, or the connector is in draft state without workspace publishing.
**Fix:**
1. **Open Standard 1-on-1 Web Chat:** Use ChatGPT Web in a standard chat thread and select or `@mention` CloudHarness.
2. **Enable Developer Mode:** Verify that **Settings → Apps → Advanced Settings → Developer mode** is enabled for your account.
3. **Publish Connector (Workspace Admins):** In **Workspace Settings → Apps → Drafts**, select CloudHarness and click **Publish** to promote it from a draft Developer MCP to an approved workspace **Custom Connector**.
4. **Verify Plan Support:** Full MCP write actions (such as `workspace_open`) are in beta for ChatGPT Business, Enterprise, and Edu plans.
5. **Start Fresh Thread:** If the connector was recently created or authorized, open a new chat session to clear stale conversation state.
6. See [ChatGPT Configuration Guide](/ai-tools/chatgpt) for complete setup steps.

---

### 9. Dashboard Shows a Diagnostic Page or JSON `authentication_failed`
**Cause:** The request reached the Cloud Harness origin without a valid Cloudflare Access assertion, so the API could not identify the caller. Typical causes: the Access application does not cover the dashboard hostname and path, a bypass or service-auth policy matched the request, the browser resolved the origin address instead of the Cloudflare-proxied hostname, or the origin no longer agrees with the live Access application (for example after the application was recreated, or after the team's signing keys rotated).

**Fix:**
1. Read the reason code shown on the page, or the `access assertion rejected` line in the API log. It names the failing check — `missing_assertion`, `wrong_audience`, and `jwks_unavailable` cover most incidents, and the diagnostic module owns the full set.
2. In [Cloudflare Zero Trust](https://one.dash.cloudflare.com/) → **Access controls** → **Applications**, confirm the application covers the dashboard hostname and path, and compare its **Application Audience (AUD) tag** with the origin's `CLOUDFLARE_ACCESS_AUDIENCE`.
3. Open the dashboard on the Cloudflare-proxied public hostname (`https://harness.zuey.me/dashboard`). A hosts-file or router override that resolves it to the origin address bypasses Access and produces this page.
4. For `jwks_unavailable` or `unknown_key`, check that the API container can reach the team's `/cdn-cgi/access/certs` endpoint and that the host clock is correct.

Non-browser clients keep receiving the compact `{"error":"authentication_failed"}` JSON body; only browser navigations render the diagnostic page, and no token, assertion, or identity claim is ever shown.

---

### 10. `DEPENDENCY_EGRESS_UNAVAILABLE` on `workspace_open` (HTTP 503)
**Cause:** The effective network profile is `dependency-access` — the shipped default — but the Linux host firewall is not provisioned, or its rules have drifted, so the runner fails the open closed instead of silently downgrading to `network-none`. When another host service such as Tailscale only inserts its own jump ahead of a managed one (for example `-A INPUT -j ts-input`), the runner moves the managed jump back to the top and continues, logging a warning. Every attestation does this, including the Settings readiness check, so a Tailscale host in its default netfilter mode is corrected again each time tailscaled re-asserts its rules; this error therefore means the managed rules are missing or changed.
**Fix:**
1. Provision the host firewall on the Docker host:
```bash
bash deploy/scripts/setup-dependency-firewall.sh
```
2. Confirm **Egress readiness** reports `Ready` on the dashboard [Settings](/dashboard/settings) page. If it still reports a rule-order reason that names a foreign chain, inspect `sudo iptables -S INPUT`, `sudo iptables -S FORWARD`, and `sudo iptables -S DOCKER-USER`; on a Tailscale host, `sudo tailscale set --netfilter-mode=nodivert` stops tailscaled from inserting its jumps at the head of those chains, but then you must add the `ts-input` and `ts-forward` jumps yourself, after the managed jumps, or Tailscale's own filtering stops applying.
3. Open the workspace again with a fresh idempotency key. The failed attempt kept its key with a `FAILED` status, and replaying that key returns the failed record without retrying the attestation.
Re-running the provisioning script is safe on every redeploy: it keeps exactly one copy of each managed jump at rule 1 and leaves other chains, such as `ts-input`, in place below it.
The rules live only in the kernel, so a reboot drops them. Deploys install and enable `cloud-harness-dependency-firewall.service`, which re-runs the provisioning script at boot after Docker and Tailscale and before the harness starts, and re-applies it on every deploy. A reason that says a managed jump `is missing` (rather than that it `must be the first` rule) means the firewall was never provisioned on this boot: check `systemctl status cloud-harness-dependency-firewall.service` and its journal, or run the script above. Deploys run the previously installed deploy script, so an existing host gets the unit from the second deploy that includes it; until then, run the script above once after a reboot. To roll the egress profile back for good, make `network-none` the default and run `sudo systemctl mask cloud-harness-dependency-firewall.service` before removing the managed rules; deploys leave a masked unit alone.
To work without egress meanwhile, reset the default to `network-none` on the Settings page or open the workspace with `networkProfile: "network-none"` under a new idempotency key. An omitted profile and an explicit `network-none` are different requests, so reusing the failed open's key with the explicit profile returns `CONFLICT`.

---

### 11. `GITHUB_PERMISSION_MISSING` / `403 Resource not accessible by integration`
**Cause:** No configured credential can perform the requested `github_action`. The GitHub App installation did not grant the scope the action needs, and no fallback credential is available for the requesting principal.
**Fix:**
1. The error names the missing scope. Add that permission to the GitHub App and approve the pending installation change on GitHub, then retry. The [GitHub App setup](https://github.com/bestagentkits/cloud-harness-mcp/blob/main/docs/github-app-private-repositories.md) guide lists which operations need which permission. An action-scoped token also carries **Contents: Read-only** so that `gh` can resolve repository metadata, so that permission is required for `github_action` even when the named action scope is already granted.
2. Alternatively, configure the fallback credential for that principal: the runner-environment `GH_TOKEN`/`GITHUB_TOKEN` in `owner-bearer` mode, or that principal's global runtime secret in Access mode. The runner-environment credential is harness-side only and never enters an executor; a principal's global runtime secret is injected into that principal's workspaces, so it also authenticates the workspace `gh` CLI.
A `403` from the helper is never retried, because the operation may already have had side effects; inspect the issue or pull request before retrying.
3. Issue actions accept a pull request number, because on GitHub a pull request is also an issue: `issue_view` returns its issue view and `issue_comment` posts a conversation comment. Those calls also need **Pull requests** permission at the same level (Read-only for `issue_view`, Read and write for comments and labels). When the installation lacks it, the error says the number most likely names a pull request and names `pull_requests`; grant the permission, or use `pr_view` / `pr_comment`.
4. `pr_merge` and `pr_auto_merge_enable` need **Contents: Read and write** as well as **Pull requests: Read and write**; the error names both scopes. Review actions (`pr_review`, `pr_review_comment`, thread, reviewer, and draft/ready actions) need only **Pull requests: Read and write**.

### 11a. Review or merge errors (`GITHUB_REVIEW_NOT_ALLOWED`, `GITHUB_REVIEW_COMMENT_INVALID`, `GITHUB_REVIEWER_UNASSIGNABLE`, `GITHUB_MERGE_BLOCKED`, `GITHUB_MERGE_CONFLICT`, `GITHUB_AUTO_MERGE_UNAVAILABLE`)
**Cause:** GitHub accepted the credential but refused the pull request operation itself.
**Fix:**
- `GITHUB_REVIEW_NOT_ALLOWED`: the acting identity authored the PR; GitHub does not let it approve or request changes on its own PR. Use `pr_comment` or have another identity review.
- `GITHUB_REVIEW_COMMENT_INVALID`: the `path`/`line` is not in the PR diff, is outdated, or `commitId` is not part of the PR. Re-read `pr_view` (`headRefOid`) and the changed files, then retry on a line inside the diff.
- `GITHUB_REVIEWER_UNASSIGNABLE`: the user is not a collaborator, is the PR author, or the team slug is not in the repository's organization.
- `GITHUB_MERGE_BLOCKED`: required checks, required approvals, branch protection, or a moved head blocks the merge. Check `mergeStateStatus` and `reviewDecision` from `pr_view`; use `pr_auto_merge_enable` to merge once the requirements pass.
- `GITHUB_MERGE_CONFLICT`: update the PR branch and resolve the conflict, then retry.
- `GITHUB_AUTO_MERGE_UNAVAILABLE`: the repository does not allow auto-merge, or the PR is already mergeable (merge it directly).
- A successful `pr_merge` or `pr_auto_merge_enable` result that carries a `warning`: the request went through, but the harness could not fully read the pull request state afterwards. Do not retry it; read `pr_view` to get the merge commit or auto-merge state.

### 11b. `GITHUB_USER_AUTHORIZATION_REQUIRED`, or a SAML single sign-on 403 for a member
**Cause:** In `cloudflare-access` and `oidc` modes a member can connect their own GitHub user (Dashboard → **Integrations → GitHub → GitHub user**). `GITHUB_USER_AUTHORIZATION_REQUIRED` (not retryable, HTTP 403 in the dashboard) means GitHub no longer accepts that saved authorization: you revoked the App on GitHub, the refresh token expired, or the runner crashed while GitHub was rotating the refresh token and the new one was never saved. No secret or App token is tried instead, even if a `GH_TOKEN` secret exists. A SAML refusal is a different, per-organization state: `GITHUB_PERMISSION_MISSING` naming `https://github.com/orgs/<org>/sso`, which revokes nothing.
**Fix:**
1. `GITHUB_USER_AUTHORIZATION_REQUIRED`: open the **GitHub user** card and click **Reconnect**. A refresh token lost to a crash is not recoverable and is fixed the same way. **Disconnect** instead returns you to the fallback secret lane.
2. SAML single sign-on: open the organization's SSO page from the error, start a session, and retry. If GitHub still refuses, revoke the App at [github.com/settings/applications](https://github.com/settings/applications) and connect again.
3. `REPOSITORY_OPERATION_NOT_AUTHORIZED` ("No GitHub credential applies to …") for a connected member: the repository owner has no installation of the App that your GitHub user can reach. Ask an owner of that account to install it.
4. A non-retryable `UNAVAILABLE` naming `GITHUB_APP_CLIENT_ID`, `GITHUB_APP_CLIENT_SECRET` and `SECRET_KEYRING`: your authorization is `connected`, but the runner lost its OAuth client credentials or keyring, so GitHub access fails closed (no secret is used) and Disconnect is unavailable. Ask the operator to restore that configuration; nothing needs reconnecting afterwards.
5. "Start the connection again" after a Disconnect: a Disconnect that lands while you are authorizing discards that authorization and revokes its token at GitHub. Click **Connect as GitHub user** again. A failed anonymous clone for an owner with no reachable installation is not retried with an App token.
Details: [Connect your GitHub user](/dashboard/github#connect-your-github-user).

### 12. `LIMIT_EXCEEDED: active workspace limit reached` on `workspace_open`
**Cause:** The principal already holds `MAX_ACTIVE_WORKSPACES_PER_OWNER` counted workspaces (`CREATING`, `ACTIVE`, `NETWORK_QUARANTINED`). A record in `REAPING` is in flight to teardown and holds no slot. Multiple concurrent workspaces are supported by design, so this is a quota rather than a harness limitation.
**Fix:**
1. Call `workspace_list` to see the counted workspaces, then `workspace_close` one you no longer need. Closing removes that workspace's files, so finalize or push unpushed work first.
2. An `ACTIVE` workspace also frees its slot when its idle or wall TTL expires. A `NETWORK_QUARANTINED` record does not expire, so close it explicitly.
3. Raise the quota in Dashboard → [Settings](/dashboard/settings#workspace-limits-lifecycle) → **Workspace limits & lifecycle**, or `MAX_ACTIVE_WORKSPACES_PER_OWNER` on the runner when no Dashboard override is set (default `3`, maximum `64`), after sizing host memory for the new limit, because each counted workspace may use up to 1 GiB of container memory, one CPU, and 256 pids.
Lowering the limit never reaps an existing workspace; it only blocks new admission and recovery until the counted total drops.

### 13. A workspace is stuck in `REAPING`
**Cause:** A teardown that failed before its final `CLOSED` write leaves the record in `REAPING`. A `REAPING` record holds no capacity slot, so it never blocks `workspace_open`; the visible symptom is a workspace that will not disappear from the dashboard.
**Fix:** Call `workspace_close` again on that workspace. The close path skips the claim for a record already in `REAPING` and retries container and path removal, so a repeat close is the supported remedy. Only the fenced dashboard close refuses a `REAPING` record with `409 CONFLICT`. If removal keeps failing, fix the underlying Docker or filesystem fault rather than running broad Docker or database cleanup.

### 14. Dashboard skill ZIP upload returns `413` below 8 MiB
**Cause:** Older managed nginx dashboard routes inherit the server-level 1 MiB request cap even though Cloud Harness accepts skill archives up to 8 MiB.
**Fix:** Deploy the current release or run `deploy/scripts/upgrade-nginx-dashboard.sh` on the host. The managed `/dashboard/` route is upgraded to `client_max_body_size 8m`. Archives larger than 8 MiB are still rejected intentionally by the API and runner.

**Also rejected as `INVALID_INPUT`:** an archive with more than 200 `SKILL.md` documents, more than 20,000 files, contents that expand beyond 32 MiB, skills whose published files add up to more than 32 MiB (a file inside nested skills counts once for each skill that contains it), a `SKILL.md` longer than 64 Ki characters, a path that is both a file and a directory, or any symbolic link or special-file entry. Each skill's whole directory is imported; `__MACOSX/`, `.DS_Store`, and files outside skill directories are ignored. A single skill above 512 files, 16 MiB, or 32 nested directory levels is reported as `LIMIT_EXCEEDED` on its own row (the result's `message` names the limit) while the rest are imported. Split a larger library into several archives.

---

### 15. `agentkit` toolkit fails during `workspace_open`
**Cause:** The licensed AgentKit kit kind fails closed by design, and each message names the missing prerequisite.
**Fix:**
1. `AgentKit kits are not configured on this instance` — the operator must set both `AGENTKIT_REGISTRY_KEY_ID` and `AGENTKIT_REGISTRY_PUBLIC_KEY` (the pinned Ed25519 registry signing key) and restart the runner.
2. `needs the <name> secret stored for this principal` — store the AgentKit licence token (an `ak_dev_`/`ak_cli_` credential) as a global secret with that name (`AGENTKIT_REGISTRY_TOKEN` unless `AGENTKIT_REGISTRY_CREDENTIAL_SECRET` changes it). The secret must be created with `purpose: provisioning`; the runner refuses a `runtime`-purpose token so it can never be injected into an executor. Credentials are never accepted as tool arguments.
3. `registry rejected the credential ... (not_licensed | not_authenticated | license_inactive)` — the token has no entitlement for that `kitId`, or is not a registry bearer. Re-issue it from the AgentKit account that owns the licence.
4. `manifest signature did not verify` / `signed by key ...; pinned key is ...` — the registry signing key rotated or the pinned key is stale. Update `AGENTKIT_REGISTRY_KEY_ID` and `AGENTKIT_REGISTRY_PUBLIC_KEY` together; do not disable verification.
5. `package digest did not match the signed manifest`, `must contain exactly one <kitId> root directory`, or `outside the <kitId> root` — the downloaded artifact is not the published package. Retry once; if it persists, treat it as an upstream publish problem instead of mounting the content.
6. `no published release for kit <kitId>` — that kit has no signed release on the requested channel yet. Try `channel: "beta"`, or pin a version that exists.

### 16. Uploaded operator skills do not appear in `skills_list`
**Cause:** The `built-in` tier is populated only when the runner is pointed at an operator-owned host directory, and only reads a strict layout.
**Fix:**
1. Set `BUILTIN_SKILLS_ROOT` to an absolute host directory in the runner environment (`/etc/cloud-harness-mcp/runtime.env` or `.env`) and restart the stack; with the variable unset the executor mounts nothing and the tier stays empty by design.
2. Upload skills as `<root>/<skill-name>/SKILL.md`; a directory without `SKILL.md` is ignored.
3. Confirm the host path is readable by the runner and that the directory exists (`deploy/scripts/bootstrap-vps.sh` creates `/var/lib/cloud-harness/skills` on first install).
4. Remember the tier outranks project skills: a same-named `.agents/skills` or `.cloud-harness/skills` entry appears under `shadowed`, not as the selected skill.
5. Only changes to already-open workspaces need a reopen; a new workspace sees an updated upload immediately.
6. `BUILTIN_SKILLS_ROOT` is reserved and is now the single name the worker reads. If the runner rejects a stored secret or environment record with that name (`INVALID_INPUT`), remove it with `secret_delete` (deletion of a reserved name stays allowed) and reopen. The removed `CH_BUILTIN_SKILLS_ROOT` override is no longer read: rename it to `BUILTIN_SKILLS_ROOT`. A container created before this change keeps its old environment until it is closed or rebuilt.

### 17. `git_log` only shows one commit, or read-only GitHub calls prompt for approval every time
**Cause:** `workspace_open` clones a single commit by default, so a fresh workspace's history is one commit deep until deepened. Separately, MCP client approval prompts key off tool-level annotations: `github_action` is annotated destructive as a whole tool because it also performs mutations, so a client can prompt even for a read action like `pr_list` since there is no per-action server approval gate.
**Fix:**
1. For history depth, pass `fetchDepth` (0 for full history, or a commit count) or `shallowSince` (an ISO date/datetime) to `workspace_open`, or call `git_fetch` afterward with `depth`, `unshallow`, or `shallowSince`.
2. For GitHub reads, call the dedicated `github_read` tool (`pr_list`, `pr_view`, `pr_diff`, `pr_review_threads`, `pr_reviews`, `issue_list`, `issue_view`, `commit_list`, `compare`, `file_read`, `tree_list`, `repository_info`, `code_search`, `batch_read`, `release_list`, `tag_list`, `ref_get`, `commit_status_get`, `check_runs_list`, `workflow_runs_list`, `workflow_run_view`) instead of `github_action`. It is annotated read-only/idempotent/non-destructive, so a client can group it or let you allow it once; how often a client prompts is the client's setting. `github_action` still accepts the older read actions for compatibility.
3. To review a pull request, read its patches with `github_read` `pr_diff` and the surrounding code with `file_read` at the returned `headSha`, instead of `git_fetch`, `git_checkout`, and `exec_run`, which are not read-only and can prompt on every call.
4. To inspect a repository without opening a workspace, or after its workspace expired or was quarantined, pass `repository: "owner/name"` to `github_read` instead of `workspaceId`. To read several files and directories at once, use `batch_read` with up to 20 `items`: one call and one helper container, every item at the same `commitSha`, and each item's own `ok`/`error`, so a `LIMIT_EXCEEDED` item (past the shared download cap) is read again on its own. No workspace or executor starts; the call needs the same GitHub grant a workspace read needs, checked again on every call, so `REPOSITORY_OPERATION_NOT_AUTHORIZED` means this principal cannot read that repository (connect GitHub or ask the operator to add it to the App installation). `CONFLICT` whose message starts with `REPOSITORY_MOVED:` means the repository was renamed or transferred: the message (and `error.repository`) names its current `owner/name`, so read it again by that name. `CONFLICT` whose message starts with `REPOSITORY_ID_CHANGED:` on a call with a `cursor` means the name now points at a different repository than the one the cursor was issued for; start again without the cursor.
5. `workspace_open` with `promoteFrom` (opening the repository and commit you read) fails: `REPOSITORY_MOVED:` or `REPOSITORY_ID_CHANGED:` means the name no longer names the repository you read, so read it again and promote from the new read; `NOT_FOUND` means the commit is not in the repository; a retryable `UNAVAILABLE` saying the checkout is not at the pinned commit usually means the instance's executor image predates pinned clones, so retry after the runner and executor image are updated together. A promoted workspace has no secrets, global ones included, until you pass `confirmEnvironmentInjection: true`.
6. `code_search` finds nothing that you know exists: GitHub's code search indexes only the default branch and skips some files (large files, some forks), so an empty result is not proof of absence; use `tree_list` and `file_read` at a pinned `sha` instead. A retryable `GITHUB_RATE_LIMITED` on `code_search` means GitHub allows only a few searches per minute: wait for `retryAfterMs`. `INVALID_INPUT` on the query means it used a qualifier other than `path:`, `language:`, `extension:`, or `filename:`; the repository is always the bound one, so drop `repo:`, and quote text that contains a colon.

### 18. A skill is missing from `skills/list`, or `skills/get` returns `-32602`
**Cause:** The [Skills over MCP](/agent-toolkits#skills-over-mcp-native-client-skills) extension serves `built-in` skills and your own enabled library skills, adds one workspace's `workspace` and `repository` skills only on that workspace's `/mcp/workspaces/<workspaceId>` endpoint, and omits any skill it cannot serve whole and verified.
**Fix:**
1. Confirm the client supports the `io.modelcontextprotocol/skills` extension and is connected to the HTTP `/mcp` endpoint. Local stdio mode and `/mcp-gateway` do not offer it; use `skills_list` / `skills_read` there.
2. For workspace and repository skills, connect to `/mcp/workspaces/<workspaceId>` for that workspace, on the same host and with the same authentication as `/mcp` (the static API-key lane forwards only `/mcp` and `/mcp-gateway`, so it cannot reach this endpoint). If that URL returns an nginx `404` page while `/mcp` works, the host predates the route: the operator runs `sudo /usr/local/sbin/cloud-harness-upgrade-nginx` (Access-mode release deploys run it automatically). If that command exits `9`, the site already routes something else under `/mcp/`; reconcile it with `deploy/nginx/cloud-harness-mcp.conf` by hand and rerun. `-32602` "workspace is not available" means the workspace is not yours, does not exist, or is no longer open (closed, failed, or lease expired); open or recover it and reconnect. A `skill://cloud-harness/workspace/...` or `.../repository/...` URI works only on the endpoint of the workspace it names. Owner-scope toolkits passed to `workspace_open` are not served over the extension; use `skills_list` / `skills_read` for those.
3. Check that the library skill is enabled, not archived or disabled.
4. Check that `SKILL.md` is UTF-8 and starts with YAML frontmatter holding a `name` (1–120 letters, digits, `.`, `_`, or `-`) and a non-empty `description`. The URI uses that `name`.
5. Remove symbolic links and special files from the skill directory, keep it within 512 files, 16 MiB, and 32 nested directory levels, use UTF-8 file names, and keep every encoded file URI within 1024 characters (non-ASCII and spaces are percent-encoded, so long non-Latin paths reach it sooner).
6. Two skills with the same name and different content in the same tier conflict, and neither is served; the same applies when one of them cannot be read. In the `repository` tier, `.agents/skills` outranks `.codex/skills`, which outranks `.claude/skills`, so only same-root duplicates conflict. A same name in different tiers is served at each tier-qualified URI. A repository skill root reached through a symbolic link (for example `.agents` linked elsewhere) is ignored.
7. `-32603` asking you to re-run `skills/get` means a workspace or repository file changed after its manifest was computed; fetch the entry again and re-read. Any other `-32603` is a transient runner failure; retry. Clients may cache results for up to 30 seconds.

---

### 19. MCP Gateway: `AUTHORIZATION_REQUIRED` or an OAuth connection error
**Cause:** A downstream MCP server set to **Authenticate with OAuth** has no usable sign-in for you. This is Cloud Harness signing in **to** that server, not your AI client signing in to Cloud Harness (see items 5 and 6 for that). It happens before the first **Connect**, after **Disconnect**, after you change the server's endpoint or manual client, or when the provider refuses to renew the token. Gateway calls from your AI client never open a browser, so they report `AUTHORIZATION_REQUIRED`, and **Test** or **Refresh tools** report it as HTTP `409`.
**Fix:**
1. Open the server in [MCP Servers](/dashboard/mcp-servers) and select **Connect** or **Reauthorize** in the **OAuth** panel of the Overview tab, then retry the call.
2. If you return to the server page with an error, the `reason` names the cause:
   - `invalid_state` or `expired` — the sign-in link was already used, replaced by a newer **Connect**, or left too long. Select **Connect** again in the same browser.
   - `denied` — you or the provider declined the request. Check the scopes and the account you signed in with.
   - `issuer_mismatch` — the provider's response did not come from the expected authorization server. Do not retry blindly; confirm the endpoint is the vendor's real MCP URL.
   - `exchange_failed` — the provider rejected the sign-in completion. The **OAuth** panel shows the sanitized error; a wrong manual client ID or secret is a common cause.
3. If the **OAuth** panel reads **Not configured** (no **Connect** button) or **Connect** reports that MCP OAuth is unavailable, the operator must set `MCP_DOWNSTREAM_OAUTH_REDIRECT_URL` (see the [environment variables reference](/reference/environment-variables)).
4. If **Connect** fails before the provider's page opens, the provider may not support automatic client registration. Register a client with the provider and enter its **Client ID** (and a client-secret global secret, if it issued one) in the server form.

---

### 20. A managed agent ends `FAILED` with `agent bootstrap failed ... repositoryContext "none"`
**Cause:** Before an `agent_spawn` agent's first turn, the runner reads the workspace's repository guidance (`AGENTS.md`, `CLAUDE.md`, `REVIEW.md`, `DESIGN.md`, client rule files) and places the applicable files ahead of the task. When that scan cannot complete (for example the executor is unavailable, or the workspace was closed or recreated meanwhile), the agent fails closed with an `UNAVAILABLE` reason instead of starting without guidance. No model lease or container was created for it.
**Fix:**
1. Check the workspace with `workspace_status`; recover or reopen it if it is not `ACTIVE`.
2. Retry `agent_spawn` with a new idempotency key. Replaying the failed key returns the failed record.
3. If the agent does not need repository guidance, spawn with `repositoryContext: "none"` to send the task alone.

If an agent started but followed the wrong files, read the `repository_context` event in `agent_logs`: it lists the injected and skipped paths with reasons (`not-targeted`, `overridden-by:...`, `duplicate-of:...`, `unreadable`, `client-configuration`, `context-budget`) and digests, never content. Choose the `repositoryContext` that matches the agent's guidance family, and compare with `workspace_context` for the same `clientProfile`, which applies the same selection. Rule files under `.claude/rules/` apply only to `claude`, and `.cursor/rules/` only to `cursor`. A `context-budget` skip means guidance and task exceeded a quarter of the agent's `maxInputTokens` (every model turn re-sends the first message); raise `maxInputTokens` or choose a narrower `repositoryContext`.

---

### 21. MCP OAuth sessions panel is read-only or shows a sync error
**Cause:** Dashboard → Settings → **MCP OAuth sessions** reads and writes the grant through the operator's Cloudflare API integration. **Last provider sync** shows a reason code when that fails; nothing is changed by a failed save unless the reason is `write_unconfirmed` or `readback_mismatch`.

**Fix:**

| Reason or state | What to do |
| :--- | :--- |
| No provider integration is configured | The grant is managed in Cloudflare Zero Trust only. An operator can add the runner-only `CLOUDFLARE_ACCESS_*` variables from the [environment-variable reference](/reference/environment-variables). |
| `provider_unreachable`, `provider_invalid_response` | Cloudflare could not be reached or answered unexpectedly. Wait, then use **Reload from provider**. |
| `provider_permission_denied`, `provider_write_denied` | The API token lacks **Access: Apps and Policies** Read or Write on the account. Replace the token and restart the runner. |
| `provider_application_not_found` | The configured account or Access application ID is wrong. |
| `provider_rejected` | Cloudflare refused the update. Try a shorter duration, or review the application in Cloudflare Zero Trust. |
| Configured read-only | Set `CLOUDFLARE_ACCESS_OAUTH_ACCESS=read-write` with a Write token to save here. |
| `provider_unsupported_application` | The application uses SCIM or is not self-hosted, so Cloud Harness will not rewrite it. Change the grant in Cloudflare Zero Trust. |
| `managed_oauth_disabled` | Turn on Managed OAuth for the application in Cloudflare Zero Trust. |
| `revision_conflict` | Someone changed the OAuth settings in Cloudflare after the page loaded. Reload and review before saving. |
| `write_unconfirmed` | The update timed out or failed on Cloudflare's side and may or may not have landed. Reload before retrying. |
| `readback_mismatch` | Cloudflare accepted the update but did not confirm it. Reload to see the values actually in effect. |
| **Set outside Cloud Harness** / **Changed outside Cloud Harness** | The value was customised in Cloudflare. Cloud Harness never overwrites it; choose **Adopt default** or save a value to manage it. |

---

### 22. Dashboard Terminal is unavailable or "No longer available"
**Cause:** [Dashboard terminals](/dashboard/terminal) live in the runner's memory and are never resumed. The most common causes are:

| Symptom | Meaning and fix |
| :--- | :--- |
| **No longer available** on an open terminal | The runner restarted, or the terminal was closed, timed out, or ended long enough ago to be discarded. Choose **New session**. Use a background task for work that must survive a restart. |
| **Timed out** | The terminal reached its idle timeout or maximum lifetime. Choose **New session**. |
| **No longer available**, "ended with its workspace" | The workspace was closed or expired, and its terminals ended with it. Renew or recover the workspace, then choose **New session**. |
| "Output stopped" under the terminal | The harness refused the output request, or it stayed unreachable through about a minute of retries. Reload the page, then re-attach the terminal from the Terminal tab if it is still running. |
| Opening fails with HTTP `429` and "too many open terminals" | The workspace already holds its limit of live terminals. Close one from the Terminal tab or [`/dashboard/terminals`](/dashboard/terminal#all-terminals), or ask the operator to raise `TERMINAL_MAX_PER_WORKSPACE` (see the [environment variables reference](/reference/environment-variables)). |
| "Unsent keystrokes were dropped" while typing or pasting | Input arrived faster than the shell accepted it, and in-order retries ran out. Wait for the shell to catch up, then send the rest again. |
| Opening fails with HTTP `503` while other workspace actions work | The workspace executor is not running, or the runner cannot reach Docker over a unix socket. Recover the workspace first. Operators: terminals require the runner's `DOCKER_HOST` to be unset or a `unix://` path. |

### 23. `bash` with `target: "toolbox"` returns `FORBIDDEN`, `LIMIT_EXCEEDED`, or `UNAVAILABLE`
**Cause:** The toolbox target runs each command in a fresh, network-less container from the executor image. Each error has one meaning:

| Error | Meaning and fix |
| :--- | :--- |
| `FORBIDDEN` | The operator has not enabled the toolbox. It is off unless `PACKAGES_ENABLED=true` (see the [environment variables reference](/reference/environment-variables)). Use `target: "workspace"` meanwhile. |
| `LIMIT_EXCEEDED` (HTTP `429`, retryable) | `TOOLBOX_MAX_CONCURRENT` toolbox commands are already running on this instance, sync and async together. Wait for one to finish, or cancel an async handle with `operation_cancel`, then retry. Operators can raise the limit. |
| `UNAVAILABLE` (HTTP `503`, retryable) | Docker could not create or start the toolbox container, or the runner could not read its state afterwards; the command did not report an exit code. Retry. If it persists, operators should check that the executor image exists on the host and that the runner can reach Docker. |

### 24. `packages_plan`, `packages_apply`, or `packages_remove` fails
**Cause:** Managed packages are planned, approved for one exact plan digest, then built in an isolated builder. Each error points to one step:

| Error | Meaning and fix |
| :--- | :--- |
| `FORBIDDEN`, "disabled on this instance" | Managed packages are off. Operators enable them with `PACKAGES_ENABLED=true` (see the [environment variables reference](/reference/environment-variables)). |
| `FORBIDDEN`, "has no Dashboard in owner-bearer mode" (or `oidc` mode) | `PACKAGES_APPROVAL_MODE=required` needs a Dashboard approver, and owner-bearer and oidc deployments have none. Operators either run with Cloudflare Access or set `PACKAGES_APPROVAL_MODE=none` deliberately. |
| `PACKAGE_APPROVAL_REQUIRED` | The plan is waiting for approval. Approve it on the Dashboard **Packages** page, then call `packages_apply` again with the same `planId` and `planDigest`. |
| `NOT_SUPPORTED` | `apt` and other system packages are not managed packages. Bake them into an executor image variant instead. |
| `UNAVAILABLE` naming a registry host | The provisioning proxy refused that host. Operators add it to `PACKAGES_PROXY_HOSTS` in the provisioning-proxy environment and restart the proxy. |
| `packages_plan` returns `state: "RESOLVING"` with a `resolutionId` | Not an error. Resolution took longer than the plan call waits (a cold uv toolchain or a large npm tree) and keeps running. Poll `packages_status` with that `resolutionId` and a `waitMs` until it is `READY` (the plan is included) or `FAILED` (with `errorCode` and `errorMessage`). |
| `NOT_FOUND`, "plan resolution not found" | Resolutions are kept only in runner memory: the runner restarted, the resolution finished more than 30 minutes ago, or enough newer resolutions finished to replace it. Run `packages_plan` again. |
| `UNAVAILABLE`, "the runner is shutting down" | The runner is restarting (for example during a deploy). Retry the plan or apply once it is back. |
| `STALE_GENERATION` | The `planDigest` does not match the current plan, the executor image changed since the plan was made (for example after a redeploy), or the plan was approved by policy and the operator has since switched `PACKAGES_APPROVAL_MODE` to `required`. For `packages_rollback` or `packages_remove`, the binding changed since you read it. Review the plan or list packages again, then retry with current values. |
| `EXPIRED` | Plans expire 30 minutes after they are made. Create a new plan. |
| `CONFLICT`, "binaries collide" | Another binding in the same scope already provides a command with that name. Roll back, replace, or uninstall that binding (`packages_remove`) first. |
| `CONFLICT`, "an apply for this package and scope is in progress" | `packages_remove` waits for no build. Let the apply finish (`packages_status`), then remove. |
| `LIMIT_EXCEEDED`, "package build limit reached" (HTTP `429`, retryable) | Two builds are already running. Wait for one to finish, then retry. |
| `LIMIT_EXCEEDED`, "owner package storage quota would be exceeded" or "maximum of … package bindings" | The owner's release bytes or binding count are used up. Uninstall packages you no longer need with `packages_remove` (or **Uninstall** on the Dashboard [Packages](/dashboard/packages) page), then plan again. |
| `PACKAGE_BUILD_FAILED`, "only wheels are supported" | uv installs pre-built wheels only and never builds a source distribution, so planning runs no package code. The package or one of its dependencies has no wheel for the managed Python. Pin a version that ships wheels, or install it in a workspace with `uv` instead. |
| `PACKAGE_BUILD_FAILED` / `PACKAGE_VERIFICATION_FAILED` | The install failed, or the built tree or a binary's launch check did not pass. `packages_status` shows the redacted output tail. Pin a different version or ask for lifecycle scripts only when the package truly needs them. |

### 25. A merge-train routine: `git_push` lock returns `CONFLICT`/`FORBIDDEN`, or a dispatched run cannot be found
**Cause:** Leased `git_push` calls are atomic on GitHub's side, so they report the remote's real state instead of retrying. Workflow dispatch is asynchronous and GitHub returns no run ID for it.
**Fix:**
1. `CONFLICT` on `expectedAbsent: true` means another holder created the lock branch first; on `expectedRemoteOid` (update or `delete: true`) it means the branch moved. Read the branch with `github_read` `ref_get`, then wait or take the new value as your next lease. `CONFLICT` on a create-only push also appears when the lock already holds the very commit you pushed: two holders pushing the same `HEAD` cannot both win, so push a commit unique to the holder (see [Git transfer](/reference/git-transfer)). After `UNKNOWN_REMOTE_STATE`, retry with the same `idempotencyKey`: a lock that already holds your refspec source's commit returns `alreadyFinalized: true`, and `CONFLICT` carries `currentRemoteOid` to compare with the commit you pushed.
2. `FORBIDDEN` "rejected by the remote's branch protection, ruleset, or hook" (`[remote rejected]`, `GH006`, `GH013`) is a policy refusal and is not retryable: the target branch requires passing checks, a pull request, or a bypass entry for the App. `GITHUB_PERMISSION_MISSING` on a push means the commit changes `.github/workflows` and the App lacks **Workflows: Read and write**.
3. After `workflow_dispatch`, poll `github_read` `workflow_runs_list` with the returned `runLookup` (`workflow`, `headSha`, `event: "workflow_dispatch"`) for a few seconds until the run appears.
4. A routine that keeps one workspace for about an hour opens it with `workspace_open` `ttlSeconds: 3600`, because `workspace_lease_renew` never extends past the wall-clock deadline (`hardExpiresAt`). The request is clamped to the instance ceiling (`workspace_capabilities.workspaceLifetime.maxWorkspaceLifetimeSeconds`; Dashboard **Maximum requestable lifetime** or `WORKSPACE_MAX_WALL_TTL_SECONDS`), so check `lifetime.capped` in the open result and stop before work the deadline cannot fit. A renewal the deadline caps returns `leaseCapped: true`, `requestedExpiresAt`, and a `leaseWarnings` entry, so check `leaseCapped` instead of `ok` before a long step. Alternatively open a fresh workspace (a `fetchDepth: 1` checkout is enough for brokered GitHub calls) for each phase.

---

### 26. ChatGPT does not receive task or agent events, or `events/subscribe` fails
**Cause:** [MCP Events](/ai-tools/chatgpt#_3-task-and-agent-notifications-mcp-events) are offered only on the remote `/mcp` endpoint, are delivered to the client's own HTTPS callback, and are never replayed.
**Fix:**
1. Connect to `https://harness.zuey.me/mcp`. Local stdio mode and `/mcp-gateway` do not offer events.
2. Check the subscription's state, last error category, and recent deliveries with `GET /dashboard/api/v1/event-subscriptions`.
3. `-32015` means the callback failed the signed verification challenge (unreachable, timed out, TLS error, non-`2xx` or redirect response, or a wrong `challenge` echo); nothing was stored. `-32602` means the callback is not a public `https` URL or the secret is not a valid `whsec_` secret. `-32012` means the request was not authenticated or a filter names a workspace, task, or agent you do not own; `-32013` means the subscription quota is reached.
4. A subscription created with an API key stops when that key is revoked or expires; subscribe again with a valid credential.
5. An event that happened before the subscription existed, or after it lapsed, is never delivered. Read the result with `tasks_status` or `agent_status`.
6. Receivers may see the same event twice; deduplicate on the `webhook-id` header.

---

### 27. MCP gateway `search` says `ranking: "lexical"` although semantic routing is on, a failure has no `diagnosis`, or `agent_status` shows no supervision advice
**Cause:** The Decision Plane is advisory and falls back silently to the deterministic result. That happens when the purpose is not listed in `DECISION_PLANE_PURPOSES` (an `exec_run`, `bash` or agent diagnosis needs `failure-diagnosis`, not only `failure-classification`), a synchronous command finished too close to the API request timeout to wait for a diagnosis, `TYPESAFE_EGRESS=off`, the owner has no TypeSafe key, the provider timed out or was rate limited, the answer was malformed or low-confidence, or fewer than two tools matched lexically. A `diagnosis` is attached only to failures the deterministic classifier could not name: `GITHUB_ACTION_FAILED`, a generic non-zero `exec_run` or `bash` exit (not 124, 126, 127 or a signal exit), or an `UNCLASSIFIED` agent terminal reason in `agent_result`. Supervision advice appears only after a run shows a stall pattern (at least 8 tool calls with a failure streak, a repeated identical failure, or the same few calls over and over), and an answer below the confidence floor shows nothing; the runner never acts on advice either way. For agent policies, the same causes make an **Advisor or approval** action wait for approval (or deny it, if the policy says so), and the decision names the reason, for example `Jev not consulted (no TypeSafe key)`; the `execution-risk` purpose also needs the advisor enabled in the global agent policy.
**Fix:**
1. Read `GET /api/v1/decision-plane/status`. `enabled` and `purposes` show what is on, `configured` shows whether this owner has a key, and `metrics.<purpose>.fallbackReasons` counts why calls fell back.
2. Search the audit log for `decision.evaluated` rows. Each one carries the `outcome` and `fallbackReason` without any prompt text.
3. Lexical results are always correct to use. A fallback is never an error.

---

### 28. An expired workspace is not auto-closed, and its `error` starts with `auto-close deferred:`
**Cause:** The recoverable grace passed, but closing the workspace would have lost work: agents were still running, or the checkout had uncommitted or untracked files, stashes, or commits on a local branch that is not on any remote. A check that could not run defers the close too. Earlier releases deleted recoverable workspaces after one hour regardless; auto-close now retains them, and the reaper retries after the longer of the grace and one hour.
**Fix:**
1. Call `workspace_recover` with `mode: "status"` or `"patch"` to see what is unsaved.
2. Push it (resume with `workspace_recover`, then `git_push`) or use `mode: "export"` to push a recovery snapshot branch.
3. Call `workspace_close`. Closing without saving first discards the work.
**Retained by auto-close** in Dashboard → [Settings](/dashboard/settings#workspace-limits-lifecycle) counts these workspaces; they no longer count against the active quota but still use disk.

---

### 29. An agent's model request fails with `400 invalid_model_request` naming a field or tool type
**Cause:** The Model Gateway charges every request against the agent's budget before sending it, and it keeps the agent inside its workspace's network profile. It refuses anything it cannot measure, and anything that would make the provider act for the agent. The error message names the refused field or tool type:
- stored Responses context: `previous_response_id`, `conversation`, or an object-valued `prompt` (a stored prompt template);
- any tool type other than the agent-run `function` and `custom` tools, such as the provider-hosted `web_search`, `file_search`, `code_interpreter`, `image_generation`, `mcp`, or `computer_use`. A hosted web search or remote MCP tool would let an agent in a `network-none` workspace reach the network through the provider;
- the fields `plugins` and `web_search_options`, which turn on provider-side web search on either API;
- on the Anthropic Messages API (Claude Code), any tool with a `type` such as `web_search_20250305`, `bash_20250124` or `code_execution_20250522` (only named client tools are allowed), the fields `mcp_servers` and `container`, and a `service_tier` other than `standard_only` (another tier could bill above the profile prices);
- image, audio, video, file, or document parts that point at a `file_id` or at a URL other than a `data:` URL, because the provider would download that content for the agent.

**Fix:**
1. The built-in agent runtime sends the full input on every turn, uses only function tools, and never sends these fields. If you see this error, a custom runtime or tool added one of them.
2. Send the full conversation as `input` on each request, and send the prompt text inline instead of a stored prompt ID.
3. Run tools in the agent as function or custom tools, and send images, audio, video, and files inline as a `data:` URL or base64.

---

### 30. `agent_spawn` fails with `LIMIT_EXCEEDED: model spend policy (...) would be exceeded`
**Cause:** The owner has set a daily or monthly model spend policy, for the whole account or for one model profile. Every spawn reserves its whole `maxCostMicros` against the policies that apply, in UTC days and months, and this spawn's cap does not fit in what is left. A running agent counts at its full cap until it ends; then it counts at what the model gateway charged. A run whose gateway accounting was lost, for example to a gateway restart, keeps counting at its full cap and is marked unreconciled. All of these amounts are estimates, not provider billing: a run counts entirely in the window it was admitted in, so spend near a day or month boundary can exceed one window's limit. The error is marked not retryable because retrying unchanged right away fails the same way. The error message names the policy, the estimated amount already committed, and the headroom left. The refused spawn created no agent, so nothing needs cleaning up.

**Fix:**
1. Lower `maxCostMicros` to fit the headroom named in the message, or wait for running agents to finish, then retry. The refused spawn recorded nothing, so the same idempotency key can be reused.
2. If the limit is too tight, the owner can raise or remove the policy through the dashboard's spend routes; see [Spend policies](/dashboard/models#spend-policies). No MCP tool changes policies; `model_spend_summary` only reads them, with the estimated spend in each window.

Per-run caps are unchanged: a policy never raises or clamps an agent's own `maxCostMicros`, which the model gateway still enforces.

---

### 31. `model_profile_create`, `model_profile_update`, or `model_connection_verify` returns `OWNER_APPROVAL_REQUIRED`
**Cause:** An MCP client may prepare model profiles, but a change that raises spend capacity, widens what agents may do, or sends a key to a new host needs the owner. The message lists the refused escalations:

| Escalation | What triggered it |
| :--- | :--- |
| `limits_raised` | A token or cost limit above the current revision's. |
| `price_lowered` | A lower price that is not pinned from the catalog (`catalogPriceRef`). |
| `credential_changed` | An update that moves the profile to another provider credential. |
| `price_unverified_for_new_route` | Override prices carried to another model or credential. |
| `proxy_operations_widened` | A proxy operation the current revision does not allow. |
| `custom_upstream_unbound` | A Custom credential's upstream URL that none of your profiles on that credential uses yet, on a create, an update, or a draft connection check. |

Nothing was saved or sent to the provider; the refusal is recorded in the audit log with the actor `mcp`. It is not retryable: the same call fails the same way. A refused call does not spend its `idempotencyKey`.

**Fix:**
1. Run `model_profile_validate` with the same change: its `escalations` list shows exactly what a save would refuse. Drop those fields to save the rest over MCP.
2. Otherwise, ask the owner to make the change on the Dashboard [Models page](/dashboard/models), where the same change is saved. Once the owner has saved a profile on a Custom upstream URL, MCP calls may use that URL with that credential.
3. A profile created over MCP starts **Disabled**. `agent_spawn` cannot use it until the owner activates it on the Models page; no MCP tool activates, disables, or deletes a profile.

---

### 32. Automation deliveries fail, or no run starts
**Cause:** A [webhook automation](/dashboard/automations) delivery is refused before it reaches a rule, or it reaches the rules and none of them starts a run. The sender sees the response (for GitHub, in the webhook's **Recent Deliveries**); the Dashboard **Automations → Deliveries** view shows what happened next. Refused deliveries are not listed there.
**Fix:**
1. `404` or an nginx page: automations are off on the API (`AUTOMATIONS_ENABLED`), the provider segment of the URL is wrong (it must be `github`, `linear`, `jira`, or `custom`), or the server is missing the managed `/integrations/webhooks/` nginx route. A Cloudflare Access login page means Access is protecting the path; the operator must add an Access bypass for `/integrations/webhooks/` only.
2. `401`: the connection id or provider in the URL is wrong, the connection is disabled or deleted, the secret does not match, or the timestamp is outside the allowed window. The response is the same for all of these on purpose. Then check:
   - After **Rotate secret**, update the provider at once; old signatures are refused immediately.
   - **Linear:** a webhook created on Linear's settings page signs with Linear's own secret, which is refused unless the connection stores that secret (paste it into **Linear signing secret** when creating the connection or in **Rotate secret**; `signingSecret` in the API). Otherwise create the webhook through the API with this connection's secret ([setup](/dashboard/automations#_2-register-the-webhook-with-the-provider)). Linear signs `webhookTimestamp` as the time the webhook was sent, and its documentation does not say whether a retry (after 1 minute, 1 hour, 6 hours) carries a fresh one, so a late retry can be refused as stale; use the Linear issue change itself again, or **Test event** on the rule.
   - **Jira:** paste this connection's secret into the webhook's **Secret** field; a generated one never matches. Jira retries a failed delivery for up to about 30 minutes, and Cloud Harness accepts a Jira event up to 90 minutes after its timestamp, so retries are accepted once (the repeat of the same delivery is ignored). A delivery older than that, or from a host whose clock is far off, is refused.
   - **Custom:** sign `<timestamp>.<raw body>` exactly as sent, prefix the hex digest with `v1=`, and send the current Unix time in seconds; a clock more than five minutes off is refused.
3. `400`: a required provider header is missing, such as `Linear-Delivery`, or `X-CloudHarness-Delivery` or `X-CloudHarness-Timestamp` for a custom sender.
4. `415`: the request is not `application/json`. For GitHub, set the webhook content type to `application/json`.
5. `429`: too many deliveries in a minute. GitHub does not retry by itself; use **Redeliver** in GitHub after a minute.
6. `503`: the runner is not answering, has automations off while the API has them on, or has no secret keyring. Ask the operator to check both services.
7. `202` with `ignored`: the event is not a label or state change a rule can use (GitHub's `ping` is always ignored), or the body verified but could not be read (listed as quarantined; filter **Deliveries** by **Quarantined (dead letter)** to see the reason). A custom body must be exactly the documented envelope.
8. `202` with `duplicate`: that delivery id, or the same signed content (for a custom sender, the same timestamp and body), was already received; nothing new runs. Give each custom event a new `X-CloudHarness-Delivery` and the current timestamp.
9. Processed but no run: the delivery's outcome names the reason, such as `no_matching_rule`, `bot_sender`, `self_trigger`, `actor_not_allowed`, `coalesced` (a run for that resource is already active), `cooldown`, or `already_triggered` after a replay. Check that the rule is enabled and use **Test event** on it.
10. A run ends `FAILED` or `EXPIRED`: its error code names the step. A private repository needs the [GitHub App](/dashboard/github) to have access to it.
11. **Publish failed:** the answer is still on the run page; the operator's runner log has the code. `OUTBOUND_NOT_CONFIGURED` means the Linear or Jira connection has no outbound credential; `LINEAR_UNAUTHORIZED` or `JIRA_HTTP_401`/`JIRA_HTTP_403` means the credential was refused; `JIRA_ADDRESS_FORBIDDEN` means the Jira site resolved to a private address. On GitHub, comments need the App's issue write access on that repository.
12. No check run on a GitHub pull request: the rule does not post back, or the [GitHub App](/dashboard/github) lacks the **Checks** write permission, so only the comment is posted. Grant it and accept the new permission on the installation; runs that already started stay comment-only.
13. A [coding run](/dashboard/automations#coding-runs) ends `FAILED`: the run page's **Coding** section shows which action stopped it and why. `CODING_DISABLED` means `AGENT_CODING_ENABLED` is off. `CODING_UNSUPPORTED` means the rule is not a GitHub rule; coding runs are GitHub-only. `ACTION_DENIED:<reason>` or `ACTION_REQUIRES_APPROVAL:<reason>` means the execution policy refused a step; simulate it on [Agent Policies](/dashboard/agent-policies). `ACTION_DENIED:APPROVALS_DISABLED` means a step needed your approval while agent approvals are off. `APPROVAL_DENIED` means you denied the held step, `APPROVAL_EXPIRED` that nobody decided in time, and `APPROVALS_DISABLED` that approvals were turned off while the run waited. `APPROVAL_STALE` means the run's workspace was closed or recreated while it waited, or the change in the workspace no longer matched the change you approved; nothing was committed or published, so label the issue again. `APPROVAL_LEASE_UNKNOWN` or `CODING_DIFF_FAILED:<code>` means the run could not safely wait for you, so it stopped instead. `CODING_VERIFY_FAILED` means the verify command failed and nothing was committed (the diff is kept as an artifact). `EFFECT_UNKNOWN` means GitHub could not confirm a push or pull request: check the repository for the run's `agent/` branch before labelling again, because the run is not retried. `BRANCH_EXISTS` means the run's `agent/` branch already existed and was left alone: delete it and label again. `HEAD_MOVED` means something in the workspace committed by itself, so nothing was committed on top. `COMMIT_UNVERIFIED` means the commit to publish was not exactly the one Cloud Harness made, or could not be read: check the repository for Git settings, replace refs or grafts that change how its history reads. `PATHS_UNVERIFIABLE` means the changed files could not be listed completely before the commit or the push: split the change. `CODING_PUBLISH_FAILED` means GitHub refused a push or pull request for another reason, such as a ruleset, a hook or a missing permission. Pushing and opening pull requests need the GitHub App to have contents and pull request write access on that repository.
14. An `agent_spawn` with `ship` does not open a pull request: read `governedRun` in `agent_status`. `BASE_UNVERIFIED` means the workspace checkout was not exactly the remote base branch's commit when the run started (or GitHub could not confirm it): spawn from a fresh checkout of that branch. `CODING_AGENT_FAILED:<status>` means the agent did not succeed, so nothing was published. `ACTION_DENIED:APPROVALS_DISABLED` means the policy holds a publish step for approval, which an interactive run cannot wait for: allow the step in the policy or use a coding automation. The other codes mean the same as for a coding run above.
15. An `agent_spawn` with `remediate` is refused or does not update the pull request: the refusal message starts with the code. `REMEDIATION_DISABLED` means `AGENT_REMEDIATION_ENABLED` is off. `LEASE_NOT_OWNED` means the named run did not open a pull request from this workspace, so pass the ship run's `governedRun.runId` and spawn in the same workspace. `LEASE_STALE` means the pull request merged, was closed, entered a merge queue, or someone else pushed to its branch. The runner never overwrites it, so start a new `ship` run from the base branch. `REMEDIATION_BUSY` means another remediation run of that pull request is still running. `REMEDIATION_LIMIT` means the pull request used its `AGENT_REMEDIATION_MAX_ATTEMPTS`. `ACTION_DENIED` naming the update push means the policy does not allow **Update own pull request branch**: activate the preset again on the Agent policies page.
16. A **Full autonomy** run opened its pull request but did not merge it: the pull request stays open and `governedRun.errorCode` says why. `ACTION_DENIED:AUTO_MERGE_NOT_ENABLED` means the project's policy has no **Auto-merge** opt-in (or you removed it). `MERGE_BASE_UNPROTECTED` means the base branch is not protected or requires no status check; add branch protection or a ruleset with required checks. `MERGE_CHECKS_FAILED` means a required check did not pass on the pushed commit (neutral and skipped count as not passed). `MERGE_CHECKS_PENDING` or `MERGE_STATE_PENDING` means the checks or GitHub's mergeability did not settle within about an hour. `MERGE_CHANGES_REQUESTED` means a review requests changes. `MERGE_REVIEW_REQUIRED` means nobody other than the harness approved the pushed commit within about an hour; approve it and merge it yourself (without a GitHub App the pull request is yours and GitHub will not let you approve it, so another collaborator must), or turn off **Require an approving review** only if you accept merges no human has read. `MERGE_CHECK_SOURCE_MISMATCH` means a required check bound to a GitHub App was reported by another App or as a commit status; find out who posted it before merging. `MERGE_HEAD_MOVED` means someone pushed to the run's branch. `MERGE_CONFLICT` and `MERGE_BRANCH_BEHIND` mean the branch must be updated first; `MERGE_PR_NOT_OPEN`, `MERGE_PR_DRAFT` and `MERGE_PR_MISMATCH` mean the pull request was closed, turned into a draft or retargeted. `MERGE_STATE_UNKNOWN` means the runner could not read or did not recognise GitHub's answer, so it did not merge. `MERGE_FAILED` means GitHub refused the merge or did not confirm it: check the pull request before merging it yourself. A run that completed with `MERGE_QUEUED` put the pull request in the base branch's merge queue; the queue merges it or drops it.
17. **Delete** on a connection is refused long after its runs ended: a finished run is still trying to close its workspace. Cancel any run that is still active. A close that keeps failing stops being retried 25 hours after the run ended, when the runner's own cleanup owns the workspace, and the delete then succeeds; ask the operator to check the runner log for `automation_cleanup_released` and the close error.
18. An agent reads **Waiting for approval** (`WAITING_FOR_HUMAN`): one of its tool calls needs your approval. Open [Approvals](/dashboard/approvals#waiting-on-you) and approve or deny it there; no AI tool can decide it. Approving continues the agent (it then reads `CONTINUED` and links the agent that carries on); denying or an expiry ends it `FAILED` with `APPROVAL_DENIED` or `APPROVAL_EXPIRED`. An AI tool waits with `operation_wait` and the approval id instead of retrying.
   A held file edit does not stop the agent: it is staged and the agent reports `ACTION_DEFERRED` for it. When the agent finishes, a **Review bundle** request on [Approvals](/dashboard/approvals) lists every staged path with its line counts; nothing is written to the workspace until you approve it, and a file that changed meanwhile fails the run with `APPROVAL_STALE`. `BUNDLE_REQUEST_FAILED` means the bundle could not be put to you (nothing was written), `BUNDLE_APPLY_FAILED` that the approved edits could not be written, and `EFFECT_UNKNOWN` that they may or may not have landed: check the listed paths in the workspace before asking again. Agents started with `ship` or `remediate` never stage edits; they wait for each held edit instead.
19. A decision is refused with `APPROVAL_STALE`: the action changed after you saw it, so nothing ran. Let the agent repeat the call; it asks again for the action as it is now.
20. **Approve & remember** is refused with `CONFLICT` or `CONFIRMATION_REQUIRED`: the policy or the list of weakenings changed since the preview, nothing was written and the request is still pending. Open the preview again and confirm. `REMEMBER_NOT_ALLOWED` means this hold can never become a rule; use **Approve**.

---

### 33. Multi-repository workspace: `needs repositoryId`, `is read-only`, or a repository-limit `LIMIT_EXCEEDED`
**Cause:** A workspace opened with `repositories` holds one checkout per alias under `repos/<alias>/`, and some tools need to know which one you mean.
- `INVALID_INPUT: <tool> needs repositoryId in a multi-repository workspace` comes from a Git, worktree, `workspace_finalize`, `workspace_recover` `export`, `github_read`, `github_action`, `skills_run`, `hooks_run`, or `hooks_activate` call without a selector. These tools never guess, so a commit or push cannot land in the wrong repository and no skill or hook runs from a repository you did not name.
- A hook activated in one checkout shows `active: false` in `hooks_list` for another checkout, even with an identical manifest: activations are bound to the repository they were made for. Activate it again with that repository's `repositoryId`. If `hooks_list` returns `unboundActivations`, those are workspace-wide activations recorded before activations were bound to one repository: they no longer run, so activate each hook again with a `repositoryId`, or clear them with `hooks_deactivate` without one (which clears every activation of the workspace).
- `FORBIDDEN: ... does not match the approved run` on `skills_run` with `approvalGrantToken` can mean the retry named a different `repositoryId` than the request that minted the grant. A skill-run approval is bound to one repository.
- `FORBIDDEN: repository <alias> is read-only in this workspace` means that repository was opened with `access: "read-only"`, which refuses pushes, pushing finalizes, recovery exports, and GitHub write actions for it.
- `LIMIT_EXCEEDED: a workspace holds at most N repositories on this instance` means the `repositories` set is larger than the operator's `MAX_WORKSPACE_REPOSITORIES`.
- `repository <alias>: ...` on `workspace_open` means that repository's clone failed. The whole open fails and no checkout is kept.
- `repositoryId is unsupported in local mode` means you are on a local stdio server, which has one directory per workspace.

**Fix:**
1. Call `workspace_repos_list` and pass the `alias` or `repositoryId` it returns as `repositoryId`.
2. To push to a read-only repository, remove it with `workspace_repo_remove` and add it again with `workspace_repo_add` and `access: "read-write"`, or open a new workspace that lists it as `read-write`. An entry's access does not change in place.
3. Open fewer repositories, or ask the operator to raise `MAX_WORKSPACE_REPOSITORIES` (see [Environment Variables](/reference/environment-variables)).
4. For a failed clone, fix that repository's URL, ref, or access, then open again with a new idempotency key.

File and command tools without `repositoryId` work on the workspace root, so paths start with `repos/<alias>/`. `read-only` is not isolation: commands in the workspace can still change files in every checkout.

### 34. Agent traces: `FEATURE_DISABLED`, `TRACE_EXPIRED`, `NOT_FOUND`, or a trace marked `unreconciled`
**Cause:**
- `FEATURE_DISABLED` (409) from any `agent_trace*` tool, or no **Traces** entry in the Dashboard sidebar, means the operator has not set `AGENT_TRACES_ENABLED=true` on the runner.
- `TRACE_EXPIRED` (410) means retention or the per-principal quota removed the trace, or the trace a list cursor continued from.
- `NOT_FOUND` means the trace does not exist or belongs to another identity; the two are reported the same way on purpose.
- `unreconciled` means the model-call spans and the agent usage ledger disagree beyond the rounding tolerance. Its `reasons` name why, for example usage missing from a model call or `recorder_degraded` when a trace write failed during the run.

**Fix:**
1. Ask the operator to enable agent traces (see [Environment Variables](/reference/environment-variables)). Runs from before the flag was on have no trace.
2. For `TRACE_EXPIRED` on a list, start the listing again without a cursor. To keep traces longer, ask the operator to raise `AGENT_TRACE_RETENTION_DAYS`.
3. Copy `traceId` exactly from a list result under the same identity that ran the agent.
4. Treat an `unreconciled` trace's totals as approximate; `agent_status` usage and the gateway settlement on the trace are the reference figures.

### 35. Notifications: no Inbox entry, a channel stays pending, or failed
**Cause:**
- No **Inbox** entry in the Dashboard sidebar, or `FEATURE_DISABLED` from the inbox API, means the operator has not set `NOTIFICATIONS_ENABLED=true` on the runner. A temporary failure does not hide the entry: the Inbox page then shows the error with **Retry**.
- An **MCP Events** delivery stays `pending` while its event waits in the webhook queue: the API's delivery worker is down or retrying the callback. It turns `stopped` when the subscription is revoked or lapses, and has no row at all when no `cloudharness.notification.created` subscription existed when the notification was written.
- A **GitHub comment** delivery mirrors the automation's own comment: `pending` while the comment is retried, `failed` with `publish_failed` when it gave up. A rule that does not publish a comment has no GitHub row.
- `stopped` with `preference_disabled` means you turned that channel off for that kind before it was delivered.

**Fix:**
1. Ask the operator to enable notifications (see [Environment Variables](/reference/environment-variables)). Runs from before the flag was on have no notification.
2. For a stuck MCP Events delivery, check the subscription on `/dashboard/api/v1/event-subscriptions` and the API delivery worker; the notification follows the event once it is delivered.
3. For a GitHub comment failure, open the automation run page and follow [troubleshooting 32](/troubleshooting#_32-github-automation-deliveries-fail-or-no-run-starts).
4. Turn the channel back on under **Delivery preferences**; a stopped delivery is not resent, but later notifications are.

---

### 36. `workspace_repo_add` or `workspace_repo_remove` is refused
**Cause:** Adding and removing checkouts is guarded so it never overwrites or discards your work.
- `INVALID_INPUT: ... applies only to a multi-repository workspace` means the workspace was opened with one `repositoryUrl`. Its checkout stays at the root, so it cannot gain siblings.
- `INVALID_INPUT: duplicate repository alias` or `duplicate repository URL`, or `LIMIT_EXCEEDED: a workspace holds at most N repositories`, are the same rules `workspace_open` applies.
- `CONFLICT: repos/<alias> already exists in the workspace tree` means something is already at that path. The harness leaves it alone.
- `repository <alias>: ...` means the clone failed. Only the new checkout was removed, and nothing was registered, so you can retry with the same idempotency key.
- `CONFLICT: repository <alias> has work that removing it would lose: ...` lists uncommitted or untracked paths, stashes, linked worktrees, or commits on no remote.
- `CONFLICT: repository <alias> is in use by ...` names the tasks, shells, sessions, terminals, or operations running inside the checkout, or says an agent is running in the workspace. It is retryable.
- `CONFLICT: a privileged command or Git transfer is writing to the workspace tree` or `another container is using the workspace tree` means a helper that can write to the checkouts is running. Each change pauses the executor and refuses to run beside such a helper. It is retryable. `UNAVAILABLE: executor could not be paused` means the executor could not be frozen, so nothing was changed.
- A result with `executorResumed: false` (and a message saying the executor could not be resumed) means the add or remove was committed and audited, but the executor stayed paused afterwards. Commands, shells, and file tools fail until it is resumed. Replaying the same idempotency key returns the committed result.
- `INVALID_INPUT: the last repository of a workspace cannot be removed` means only one checkout is left.
- `CONFLICT: Idempotency key reused with different repository change parameters` means the key was already used for another change.
- `EXPIRED` means the workspace was closed, expired, or recovered during the change. Nothing was registered or removed.

**Fix:**
1. Pick a free alias, check `workspace_repos_list`, or move the existing `repos/<alias>` directory away.
2. Before removing, commit and push the work (or delete what you do not need), remove linked worktrees with `worktrees_remove`, and drop stashes.
3. Wait for the named work to finish, or cancel it with `tasks_cancel`, `shell_close`, `sessions_close`, or `agent_cancel`, then retry.
4. To end the last checkout, close the workspace with `workspace_close`.
5. Use a new idempotency key for each distinct change.
6. After `executorResumed: false`, call `workspace_recover` with `mode: "resume"`; it resumes the paused executor (a runner restart does too). A `dependency-access` workspace, or one whose executor cannot be resumed, gets a rebuilt executor from the retained checkouts, so running processes end. A recover sent while a repository change or Git transfer still holds the pause, or while another recover of the same workspace is running, returns a retryable `CONFLICT`; retry it shortly.

### 37. `agent_spawn` returns `NOT_SUPPORTED` for `continueFrom` or `runtime: "pi-durable"`
**Cause:** Continuing an agent and the durable engine are off by default. `continueFrom needs agent session persistence, which is off on this instance` means the operator has not set `AGENT_SESSION_PERSISTENCE_ENABLED` (or, for a durable predecessor, `AGENT_DURABLE_RUNTIME_ENABLED`). `the pi-durable agent runtime is off on this instance` means `AGENT_DURABLE_RUNTIME_ENABLED` is off. Nothing was created.

The same code for `runtime: "codex"` or `"claude-code"` means the managed CLI engine cannot start on this instance: `... agent runtime is off on this instance` (the operator has not set `AGENT_CODEX_RUNTIME_ENABLED` / `AGENT_CLAUDE_CODE_RUNTIME_ENABLED`), `... is not installed in the agent image` (rebuild it with `INCLUDE_MANAGED_CLI_RUNTIMES=true`), `... is outside the supported range` (the image's CLI version is not in `apps/runner/managed-cli-runtimes.json`), `... speaks openai-responses and the profile uses openai-completions` (pick a model profile on the Responses API for Codex), or `... speaks anthropic-messages and the profile uses ...` (pick a model profile with the Anthropic Messages API mode for Claude Code). A Pi engine on a Messages profile is refused with `... speaks openai-completions, openai-responses and the profile uses anthropic-messages`. Nothing was created; spawn on the default engine.

**Fix:**
1. Without the flag, spawn a new agent and include what it needs from the earlier one in its prompt. Omit `runtime` to use the default engine.
2. Otherwise ask the operator to enable the flag; see [Environment Variables](/reference/environment-variables). An agent that ran while persistence was off has no stored session and cannot be continued later (`CONFLICT`).
3. A durable agent that ends `FAILED` with `the durable agent runtime is not installed in this agent image` needs an agent image built with `INCLUDE_DURABLE_RUNTIME=true`; this is an operator fix.
4. `this durable agent session was written by an earlier durable engine (Pi Durable 1.3.0) and is sealed on this release` means the agent ran before the instance upgraded its durable engine. Its session cannot be continued; its `agent_status` reports `session.continuable: false`. Spawn a new agent and restate the context in its prompt.

---

### 38. A durable agent ends `LIMIT_EXCEEDED` with `durable agent session exceeded its size limit or a session byte budget`
**Cause:** A durable agent and every agent that continues it share one session store. It grew past `AGENT_DURABLE_MAX_LINEAGE_BYTES`, or the instance's stored sessions reached one of the `AGENT_*_SESSION_BYTES` budgets, which durable session stores count toward like persisted conversations. The runner ended the run and refuses further writes to that store. If the store is still over `AGENT_DURABLE_MAX_LINEAGE_BYTES` when the run ends (measured after closing, against the cap configured then), `agent_status` reports `session.continuable: false` and `continueFrom` is refused with `CONFLICT`. Past a session byte budget the agent stays continuable, but a continuation hits the same limit until the budget frees up.

**Fix:**
1. Start a new agent without `continueFrom`, and give it a summary of the earlier work.
2. Close workspaces whose agent sessions are no longer needed to free budget, or, if long durable chains are expected, ask the operator to raise the cap within its documented bounds.

**After the durable engine is turned off:** `agent_spawn` with `continueFrom` of a default (`pi-coding`) agent can be refused with `LIMIT_EXCEEDED` (`persisted agent sessions would exceed the workspace session byte budget`). Durable session stores left in your workspaces still count toward the session byte budgets until their workspace closes or retention purges them. The durable lineage cap does not apply here, so raising it does not help. Either ask the operator to raise the session budgets, or close the workspace and brief a new agent in a new one; closing deletes the workspace's stored sessions, including the one you meant to continue.

---

### 39. An agent reports `EFFECT_UNKNOWN` for a write, delete, or move
**Cause:** The earlier agent was stopped (cancelled, killed, or interrupted by a runner restart) while that change was in flight, and the runner could not tell from the workspace whether it landed. It did not run the change again: a durable agent (`runtime: "pi-durable"`) reruns the interrupted call under its original request ID, and the runner answers it without running the change. A cancelled durable agent is the exception: its unfinished calls are aborted, not rerun, so a continued agent may issue the change again; check the workspace first. An interrupted agent is never reported as `SUCCEEDED`. A running agent gets the same answer when the runner's request to carry out a change fails partway (for example, the runner is stopping), because the change may have landed before the failure; a failed read stays a plain failure. `EFFECT_NOT_APPLIED` instead means the write provably did not land.

**Fix:**
1. Read the affected file or path before repeating the change; the agent receives the same instruction.
2. For `EFFECT_NOT_APPLIED`, the agent may simply issue the change again.

---

### 40. `workspace_repos_finalize` returns `status: "partial"` or `"failed"`
**Cause:** At least one repository step failed. The call is not atomic: repositories finalized before the failure keep their commits, pushes, and pull requests, and nothing is rolled back. Without `continueOnFailure`, the steps after the failure are `SKIPPED` and were not attempted. A step's pull request is `SKIPPED` when its push did not succeed. `CONFLICT: Idempotency key reused with different workspace_repos_finalize parameters` means the same key was sent with a different repository list, message, option, or order. `FORBIDDEN` before anything ran means a step pushes to a `read-only` repository.

**Fix:**
1. Read `data.repositories`: each entry's `finalize.error` or `pullRequest.error` names the cause, using the same codes as `workspace_finalize` and `github_action`.
2. Fix the cause (for example, pull and rebase a rejected branch, or grant the GitHub App access), then call again with the same idempotency key and the same input. Steps that already succeeded are returned as recorded and are not committed or pushed again.
3. To change the plan, use a new idempotency key; repositories already pushed then report a clean tree and push nothing new, and an open pull request whose head is exactly that pushed commit is adopted instead of failing as a duplicate.
4. If the call returned `TIMEOUT` or was cancelled, nothing recorded was lost: steps that had not started are `SKIPPED`. Replay the same key and input to continue. `CONFLICT` with "in progress" means another coordinated finalize or a `workspace_repo_add`/`workspace_repo_remove` is still running for this workspace; retry after it ends.

---

### 41. `git_merge` or `git_rebase` fails with `Committer identity unknown`
**Cause:** Git found no usable author or committer identity for an operation that creates a commit. The harness passes the resolved identity (explicit call arguments, then the workspace identity, then the owner default, then `Cloud Harness Agent`) to `git_commit`, `git_merge`, `git_rebase`, `git_pull`, and `workspace_finalize`. When nothing is configured, a merge or rebase keeps an identity the checkout's own Git config provides, and uses `Cloud Harness Agent` only when there is none. The identity is supplied per command, so `git config user.name` inside the workspace stays empty by design; a raw `git merge` or `git commit` run through `exec_run` or `bash` does not receive it.

**Fix:**
1. Check what the workspace will record with `git_identity_status` and its `workspaceId`; `source` says whether the identity comes from the workspace, the owner, or the default.
2. If the error still appears, set an identity with `git_identity_set` (add `workspaceId` to scope it to one workspace) and retry the merge or `git_rebase` with `action: "continue"`. A real source conflict is reported without the `git_identity_set` hint.

---

### 42. MCP calls return HTTP `429` `rate_limited` again and again
**Cause:** Each authenticated client has a per-minute request budget and a cap on requests in flight at once, and requests that have not authenticated yet share one instance-wide budget of the same kind. The JSON body names which one was hit in `scope` (`requests_per_minute` or `concurrent_requests`), and `Retry-After` (seconds) and `retryAfterMs` say how long until it frees: the rest of the current minute for the request budget, about one second for the in-flight cap. A request sent before then is refused again.

**Fix:**
1. Wait at least `Retry-After` before the next call instead of retrying in a tight loop.
2. Batch reads (for example `files_write_batch`, or one `github_read` list with a larger `limit`) and avoid running many tool calls in parallel from one client.
3. If it persists while the client is idle, look for a stuck or duplicated client using the same credential, or for a flood of unauthenticated requests against the shared budget.

### 43. `agent_result` returns `NOT_SUPPORTED`, or reports `UNVERIFIED` or `UNKNOWN_EFFECTS`
**Cause:** `agent_result needs AGENT_AUTONOMY_ENABLED, which is off on this instance` means the owner has not turned on the autonomous-agent surface; it is off by default. A successful agent is reported as `UNVERIFIED` on purpose: nothing has checked its Definition of Done, and the runner never reports `VERIFIED` on the model's word. Only `agent_verify` on a mission root can produce `VERIFIED` (item 51). `UNKNOWN_EFFECTS` means a workspace change the agent made has an unknown outcome. Reads never count as changes. A compacted agent (its workspace closed past retention) reports `outcome: null`: its evidence is gone, so no verdict is given.

**Fix:**
1. Without the flag, read the agent with `agent_status`, or ask the operator to set `AGENT_AUTONOMY_ENABLED=true` and restart the runner; see [Environment Variables](/reference/environment-variables).
2. For `UNVERIFIED`, check the result yourself (run the tests, read the diff) before relying on it, or spawn the work as a mission with a Definition of Done and call `agent_verify`.
3. `RAISE_BUDGET` appears only when the agent's own budget ended the run; for provider throttling or a per-request bound the next action is `INSPECT_LOGS`.
4. For `UNKNOWN_EFFECTS`, inspect the affected files and Git state before asking for the work again, as for `EFFECT_UNKNOWN` in item 39.

### 44. `agent_spawn` fails with `INVALID_INPUT: profileId was omitted and no default model profile is set` (or `the default model profile is not active`)
**Cause:** The call omitted `profileId`, and the owner has no usable default model profile: none is set, or the saved default was disabled. The spawn is refused rather than sent to another profile. The error's next step (`configure`) points to `/dashboard/models` and suggests `model_profile_list`.

**Fix:**
1. Pass `profileId` explicitly; `model_profile_list` lists your profiles and shows `defaultProfileId`.
2. Or, as the owner, pick an active profile under **Default for subagent spawns** on the Dashboard [Models page](/dashboard/models#default-for-subagent-spawns).

### 45. Connecting with `?profile=` returns HTTP `400` `invalid_profile`, or a tool seems missing
**Cause:** Only `profile=core` and `profile=full` are accepted, once and in lower case; anything else, such as `?profile=CORE`, `?profile=`, or the parameter twice, is refused before any MCP traffic. Under `profile=core` the client lists only the core tools, so a tool such as `git_status` does not appear in its list.

**Fix:**
1. Use exactly `?profile=core` or `?profile=full`, or drop the parameter for the full list.
2. Under `core`, ask the model to call `tools_discover` (for example with `domain: "git"`), then call the tool by name; it works with the same permissions as under `full`. See [Tool profiles](/ai-tools/overview#tool-profiles).

### 46. A retried `workspace_open` (or `shell_open`, `sessions_open`, `tasks_run`) created a second one
**Cause:** On these four creates the `idempotencyKey` is optional, and when it is omitted the server generates a fresh one, so a retry without a key is a new operation. `agent_spawn` and `agent_message` always require a key, because they spend model budget.

**Fix:**
1. Close the duplicate (`workspace_close`, `shell_close`, `sessions_close`, `tasks_cancel`).
2. When a lost response may be retried, pass your own `idempotencyKey` and reuse it on the retry; the same key and input return the original result.

### 47. An agent ends `FAILED` with `terminalReasonCode` `PROVIDER_RATE_LIMITED` or `PROVIDER_TRANSIENT`
**Cause:** The model provider kept throttling the agent (`PROVIDER_RATE_LIMITED`, reason `model provider rate limited: ...`) or kept failing before it answered (`PROVIDER_TRANSIENT`, reason `model provider unavailable: ...`: a 502 or 503, a dropped connection or a request timeout). The agent already retried each request a few times with backoff, honouring the provider's `Retry-After`; the waits for one request stay within half of the agent's deadline, a bound per request rather than for the whole run. A `Retry-After` longer than the retry limit fails the request at once rather than waiting out the deadline. Every attempt was charged to the agent's lease like any other request, and a failed attempt keeps its whole reservation, so retries use up budget even though they never pass the hard limit. This is not an exhausted budget: a lease refusal ends the run `LIMIT_EXCEEDED` with `GATEWAY_BUDGET_REFUSED` and is never retried.

**Fix:**
1. Raising the agent's budget does not help. Wait for the provider's limit to reset, or pick another model profile.
2. Continue the work with `continueFrom` when `agent_status` reports `session.continuable: true`, or spawn a new agent.
3. If it happens on every run, check the provider account's rate limits and status page with the operator.

### 48. An agent ends `FAILED` with `dependency bootstrap failed: ...`
**Cause:** On a `dependency-access` workspace the runner installs the checkout's npm lockfile before the agent starts, then runs the agent's tools in a network-disabled sandbox. One of those steps failed, so the agent did not start and no model lease or agent container was created. The reason names the step:
- `DEPENDENCY_EGRESS_UNAVAILABLE`: the host firewall attestation failed, so nothing was installed.
- `package-lock.json was refused: ...`: the lockfile has an entry that is not a registry tarball with a sha512 integrity (for example a Git, file or link dependency), is a symlink, or is too large.
- `npm ci exited with N: ...`: the install itself failed; the reason ends with the redacted tail of its output.
- `npm-shrinkwrap.json is not supported by the dependency bootstrap`: npm would prefer the shrinkwrap over the admitted lockfile, so the install refuses it. Remove the shrinkwrap, or spawn with `dependencyBootstrap: "none"`.
- `needs package-lock.json at the checkout root` or `needs a workspace with a single checkout`: `dependencyBootstrap: "lockfile"` was requested where it cannot run.
- `the agent tool sandbox ...`: the sandbox could not be created, or Docker did not report it as network-disabled.

**Fix:**
1. For an egress failure, confirm the firewall from the Settings page (see [Settings](/dashboard/settings)).
2. For a refused lockfile, fix the dependency, or spawn with `dependencyBootstrap: "none"` and a new idempotency key to start the agent without installing.
3. For an install or sandbox failure, check `workspace_status`, then retry `agent_spawn` with a new idempotency key.

The bootstrap never falls back to running agent tools with network access. Agent commands on a `dependency-access` workspace see no runtime secret, including `GH_TOKEN`, so use the brokered Git tools to publish.

### 49. Startup fails with `CLOUD_HARNESS_PROFILE must be one of minimal, standard, autonomous`, or a profile does not turn a feature on
**Cause:** The API and runner refuse an unknown profile name rather than starting a narrower or wider instance. A profile also never overrides a flag you set yourself, including an empty value, and it leaves a dependent flag off when you switched its prerequisite off (for example `AUTOMATIONS_ENABLED=false` keeps coding automations and approvals off under `autonomous`). Managed agents additionally need their image, gateway and model profiles, which no profile supplies.

**Fix:**
1. Use exactly `minimal`, `standard` or `autonomous`, or remove the variable for `minimal`.
2. Run `cloudharness doctor`: its profile check lists the flags the profile defaulted and those set explicitly. Remove the explicit entry from the env file to let the profile decide, then recreate the API and runner.
3. An explicit dependent flag without its prerequisites, such as `AGENT_CODING_ENABLED=true` with `AGENT_POLICIES_ENABLED=false`, still fails startup by design; turn the prerequisite on or the dependent off.

### 50. `cloudharness connect` says `API_PUBLIC_HOSTS names no public host` or `needs the API-key gateway`
**Cause:** `connect` builds the URL from `API_PUBLIC_HOSTS` (or `API_KEY_GATEWAY_PUBLIC_URL` for the API-key lane), ignoring loopback hosts. Cursor and Gemini can only send a static header, so on a Cloudflare Access instance they need the API-key gateway; ChatGPT supports only the OAuth lane.

**Fix:**
1. Pass the public origin with `--url https://your-host.example.com`.
2. Enable the [API-key gateway](/dashboard/api-keys) for header-only clients, or choose another lane with `--lane`.

### 51. `agent_verify` reports `BLOCKED`, `FAILED` or `CONFLICT`, or a mission spawn is refused
**Cause:** The runner-side verifier checks a finished mission root. `BLOCKED` means it could not run, and its `code` says why:
- `ROOT_NOT_SUCCEEDED`, `MEMBERS_ACTIVE` or `UNKNOWN_EFFECTS`: the root did not succeed, an agent of the mission is still running, or a change has an unknown outcome.
- `NO_DEFINITION_OF_DONE`: the mission has no recipes.
- `RECIPE_NOT_APPROVED`: a recipe is not owner-pinned, or it changed since the owner pinned it.
- `WORKTREE_UNAVAILABLE`: the workspace is not a single repository, it moved to a new generation, or the runner already removed the mission's merged worktrees after the mission closed.
- `FAILED_MEMBER_CHANGES`: an agent of the mission that did not succeed made changes (any mutation, `exec_run` included) in the checkout, or in the worktree of a child that succeeded. The runner cannot separate them from the work of the agents that succeeded.
- `TOO_MANY_MEMBERS`: the mission has more agents than the verifier reconciles.
- `GIT_FAILED`: a Git step failed, or there were too many changed paths to check.
- `RUNNER_RESTART`: the runner restarted while the verification ran.

`FAILED` means a recipe exited non-zero (`RECIPE_FAILED`) or a changed path was refused (`PATH_CHECK_FAILED`: credential-like files and worktree metadata always fail; CI configuration fails unless `allowCiChanges` is set). A path refused before reconciling means nothing was committed. `CONFLICT` means a child's worktree branch did not merge cleanly, and nothing was overwritten.

Verification commits on the checkout's current branch, and only `PASSED` keeps those commits. After any other result the branch is back at the commit it held when verification started (`baseSha`), and the working tree still holds every change, uncommitted.

A mission spawn fails for one of these reasons:
- `LIMIT_EXCEEDED`: the shared pool, the concurrent-child limit (retryable) or the deadline cannot cover the agent.
- `FORBIDDEN`: a child asked for more than its parent has.
- `NOT_SUPPORTED`: missions need `AGENT_AUTONOMY_ENABLED`.

An agent ending `LIMIT_EXCEEDED` with `terminalReasonCode` `STUCK_LOOP` repeated the same failing tool call past `AGENT_STUCK_LOOP_STOP_AFTER`. `MISSION_DEADLINE` means the mission's wall-clock limit ended it.

**Fix:**
1. Read `agent_result.verification` (or the agent's **Mission** section on the Dashboard) for the failing recipe's exit code and output tail, the refused paths or the conflicting paths.
2. For `FAILED` with `nextAction` `REMEDIATE`, call `agent_verify` again with a new `idempotencyKey` and `remediate: true`, or spawn a fixing child yourself. Then verify again once it finishes; a member that joins after a verification makes that verification stale.
3. For `RECIPE_NOT_APPROVED`, ask the owner to pin the recipe under **Agent policies** before you verify again.
4. For `CONFLICT`, give the overlapping files to one child, or resolve them in the root checkout, then verify again.
5. For `FAILED_MEMBER_CHANGES`, review the checkout's changes yourself. Verifying again cannot clear it, so start a new mission for the work, and give children that may fail `isolation: "worktree"`.
6. For a refused spawn, lower the child's caps, wait for running children to settle, or start a mission with a larger pool.
7. For `STUCK_LOOP`, read the agent's logs for the repeated error and change the instructions or the environment before you spawn again.

---

### 52. A tool returns `UNAVAILABLE`, `TIMEOUT` or `INTERNAL_ERROR` mentioning the runner, or a batch of reads stops at the first failure
**Cause:** The API could not get a usable answer from the runner. The message says which case it is: the connection was refused (the request was not delivered), the connection closed before or while the answer was read (a mutation may have been applied), the request timed out, an HTTP error came back without a runner answer (for example a proxy's 502), or the runner answered with a response that does not match the API's contract or refused the API's credential (`INTERNAL_ERROR`: the API and runner run different versions, or their tokens differ). A failed call is a tool result with `isError: true`; its code is in `structuredContent.error.code`. A client that shows it as an "invalid argument" error is mislabelling it.

**Fix:**
1. For a retryable `UNAVAILABLE` or `TIMEOUT`, wait `retryAfterMs` and retry. Retry reads freely; re-read the state before retrying a mutation when the message says the connection closed before an answer.
2. In a concurrent batch, collect results with `Promise.allSettled` (or check each result's `ok`) so one failure does not discard the others, retry only the failed calls, and keep the batch small.
3. For `INTERNAL_ERROR` about the runner contract, the operator redeploys so the API and runner run the same release; for one about the API credential, the operator gives both the same runner token. Retrying does not help.
4. If `UNAVAILABLE` persists, the operator checks the runner container's health and restart history.

---

### 53. `agent_spawn` with `accountConnectionId` returns `FEATURE_DISABLED`, `NOT_FOUND`, `AUTHORIZATION_REQUIRED` or `DEPENDENCY_EGRESS_UNAVAILABLE`
**Cause:** Running a managed CLI agent on your own native subscription login is an owner opt-in exception, and it is off by default. `FEATURE_DISABLED` means the operator has not set `AGENT_CODEX_NATIVE_LOGIN_ENABLED` (or `AGENT_CLAUDE_CODE_NATIVE_LOGIN_ENABLED`). `NOT_FOUND` means the connection id is not one of yours. `AUTHORIZATION_REQUIRED` means the connection is not signed in, and `FORBIDDEN` that it was revoked or disabled. `DEPENDENCY_EGRESS_UNAVAILABLE` means the runner could not attest the provider-only egress proxy for that agent. Nothing was created in any of these cases. An agent that was accepted and then ends `FAILED` before it starts lost its connection between the spawn and the launch.

**Fix:**
1. Omit `accountConnectionId` to run in API-key mode through the Model Gateway.
2. Use only a connection id you own, and sign it in again when asked.
3. For `DEPENDENCY_EGRESS_UNAVAILABLE`, the operator checks that the runner can create the `AGENT_NATIVE_LOGIN_EGRESS_NETWORK` bridge and run the agent image. The runner never falls back to another network.
4. Leave native login off until the operator has accepted the exposure described in the security model: repository code in that agent container can read the login.

### 54. `agent_spawn` with `accountConnectionId` returns `RATE_LIMITED` or `PROVIDER_UNAVAILABLE` as `UNAVAILABLE`
**Cause:** The owner turned on runtime account admission, and the account's recent runs reported upstream trouble. `RATE_LIMITED` means a run on this account was throttled by the provider, so the account cools down for a short time that grows with each throttle in a row. `PROVIDER_UNAVAILABLE` means several of your runs in a row got server errors from the provider itself, as the Model Gateway recorded them (an error the agent only reports, or the gateway's own failure, never counts), so your new runs on that provider wait until the circuit's open window ends; other users are not affected. Both are retryable and created nothing. Cancelling an agent, an exhausted harness budget or an invalid request never causes them.

**Fix:**
1. Wait a few minutes and spawn again with the same account. One successful turn on the account ends its cooldown and closes the circuit.
2. If it keeps happening, check the provider's status page and your provider rate limits. The harness does not guess vendor limits; it only reacts to what runs report.

### 55. A native Claude Code agent ends `FAILED` because "the account's included usage is exhausted", then `agent_spawn` returns `QUOTA_EXHAUSTED`
**Cause:** The agent ran on your own Claude subscription login, and Claude Code reported that the plan's included usage is spent (`credits_required`). Claude Code documents that such a session cannot continue until usage credits are bought. With runtime account admission on, the harness records this for that login only. New spawns on it are refused with `QUOTA_EXHAUSTED` (`LIMIT_EXCEEDED`) for a while, because Claude Code does not document when the usage resets. A native run never moves to another login or account.

**Fix:**
1. Wait for your plan's usage to reset, or add usage credits to your subscription, then spawn again on the same login. A successful turn on the login clears the refusal at once. Otherwise it lapses after a short time.
2. To keep working now, spawn without `accountConnectionId` to run in API-key mode through the Model Gateway. The harness never makes that switch for you.
