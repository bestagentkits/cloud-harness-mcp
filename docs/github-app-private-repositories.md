# GitHub App setup for private repositories

Cloud Harness uses a GitHub App only inside the trusted runner to clone, fetch,
pull, and optionally push private GitHub repositories. The runner exchanges the
App credentials for a short-lived installation token scoped to the repository
being operated on. The credential is not placed in the checkout, Git remote,
executor environment, or MCP result.

This guide covers GitHub.com. It assumes the private, single-owner deployment
described by the [security model](security-model.md).

## Optional: use a token instead of an App

A GitHub App is optional. When no App repository token can be minted, the
runner falls back to an operator-supplied credential, resolved in this order:

1. `GH_TOKEN`, then `GITHUB_TOKEN`, from the runner's process environment (each
   also accepting a `_FILE` form).
2. An active global `runtime` secret named `GH_TOKEN`, then `GITHUB_TOKEN`, held
   by the requesting principal (create it in the dashboard).

Step 1 is honored only in `owner-bearer` mode. `cloudflare-access` deployments
use step 2 so that one operator-wide credential cannot authorize a different
principal. A value shorter than 20 characters, or containing whitespace, is
ignored rather than sent to GitHub.

A token is inherently weaker than an App: it is not scoped to one repository
and cannot be bounded by an installation grant. Prefer a fine-grained token
limited to the repositories the workspaces need, and expect it to authorize any
operation its own scopes allow, because the runner cannot narrow it.

The credential is used for `github_action` and for private clone, fetch, pull,
and push. It travels over `stdin` into ephemeral helpers exactly like an App
token, and is registered with the ingest-time redactor.

This environment credential authenticates harness-side operations only; it is
never placed in an executor environment. To authenticate the `gh` CLI inside a
workspace, create a global runtime secret named `GH_TOKEN` or `GITHUB_TOKEN`,
which is injected into the executor and readable by workspace processes.

`GH_TOKEN` shadows `GITHUB_TOKEN`: only the first usable name is sent, so a
wrong `GH_TOKEN` hides a correct `GITHUB_TOKEN`. A fine-grained personal access
token covers one resource owner, and one that is pending organization approval
is refused with a 403. When a clone with such a token fails and the principal
has an installation on the repository owner, the runner reconciles it and
retries once with an App token. A clone failure names the credential source
(`github-app`, `github-user`, `principal-global-secret`, `runner-environment`, or
`none`). In the multi-principal modes this fallback applies only to a principal
without a [GitHub user authorization](#connect-your-github-user-members), or one
that disconnected it.

## Decide the required access

Before creating the App, list the repositories Cloud Harness must access and
choose the narrowest permission level:

| Intended operation | Repository permission |
| --- | --- |
| Clone, fetch, and pull | **Contents: Read-only** |
| Push ordinary repository changes | **Contents: Read and write** |
| Push changes under `.github/workflows/` | **Contents: Read and write** and **Workflows: Read and write** |
| Read issues and pull requests through `github_action` | **Issues: Read-only**, **Pull requests: Read-only**, and **Contents: Read-only** |
| Create, comment on, label, or close issues; comment on or update pull requests; create pull requests | **Issues: Read and write**, **Pull requests: Read and write**, and **Contents: Read-only** |
| Submit reviews, inline comments, thread replies or resolution, reviewer requests, and draft/ready changes on pull requests | **Pull requests: Read and write** and **Contents: Read-only** |
| Merge pull requests or enable auto-merge (`pr_merge`, `pr_auto_merge_enable`) | **Pull requests: Read and write** and **Contents: Read and write** |
| Read or post commit statuses (`commit_status_get`, `commit_status_create`) | **Commit statuses: Read-only** or **Read and write**, and **Contents: Read-only** |
| List check runs for a commit (`check_runs_list`) | **Checks: Read-only** and **Contents: Read-only** |
| Create or update check runs (`check_run_create`, `check_run_update`), including the check run a pull request automation reports | **Checks: Read and write** and **Contents: Read-only** |
| List or view workflow runs; dispatch a workflow or re-run failed jobs (`workflow_runs_list`, `workflow_run_view`, `workflow_dispatch`, `workflow_run_rerun_failed`) | **Actions: Read-only** or **Read and write**, and **Contents: Read-only** |
| Use a branch as a create-only, compare-and-swap, or delete-if-match lock through `git_push` leases | **Contents: Read and write** |
| Create organization repositories (`github_repository_create`) | **Administration: Read and write** on the organization installation |

If the installation has no **Contents** permission, the runner records no
repository grant for it, mints no App token (git would refuse it with
`403 Write access to repository not granted`), and `workspace_capabilities`
reports `read`/`push` as false with `repositoryAccessReason`: "GitHub App
installation lacks the Contents permission; an owner must approve it". Approve
the permission request on the installation, then reconcile the installation.

Every other repository, organization, and account permission can stay at **No
access**. `Contents` is the permission for HTTP Git access and is also required
for every brokered `github_action`, because the action-scoped token always
carries `contents: read` so that `gh` can resolve repository metadata over the
GraphQL API. `Workflows` is needed only when the App must access or edit GitHub
Actions workflow files. The
issue and pull-request permissions are required only for the brokered
`github_action` operations: without them, `gh` is authenticated and the clone and
push paths still work, but a write returns `GITHUB_PERMISSION_MISSING` (GitHub's
`403 Resource not accessible by integration`) naming the scope to add. GitHub's
comment and label endpoints accept **either** `Issues: write` **or** `Pull
requests: write`, so a pull-request action is satisfied by the Pull requests
permission alone; issue actions need the Issues permission. An issue action on a
pull request number (every pull request is also an issue) additionally needs the
Pull requests permission, which the runner requests when the installation grants
it. See GitHub's
[permission guide](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/choosing-permissions-for-a-github-app).

### Adding a permission later

GitHub Apps permissions are declared on the App and granted per installation.
After adding a permission, the App's installations keep the old grant until the
owner approves the change:

1. Open the App's settings, add the permission, and save.
2. Open each installation and approve the updated permissions when GitHub marks
   the installation as needing attention; GitHub shows a banner on the App's
   installations page until this is done.
3. Reconcile the installation from the dashboard GitHub page so the runner
   records the newly granted levels; the runner reads permissions during that
   verification, not at startup, so restarting alone does not refresh them.

## 1. Register the GitHub App

Create the App under the account that owns the target repositories, or under
their organization:

1. Open the personal or organization **Settings** page.
2. Select **Developer settings** → **GitHub Apps** → **New GitHub App**.
3. Enter a unique name and a homepage URL. The Cloud Harness repository URL is
   sufficient when the App has no separate website.
4. Under **Setup URL (optional)**, enter
   `https://<your-dashboard-domain>/dashboard/integrations/github` and check
   **Redirect on update**. GitHub returns to the Setup URL with the
   installation ID (and, after a new installation, the setup `state`).
   **Redirect on update** also returns there after an existing installation
   is changed; that path carries no `state`. An App already registered with
   the legacy `/dashboard/github` Setup URL keeps working: that path redirects
   to the Integrations page and carries only the validated `state`,
   `installation_id`, and `setup_action` callback parameters
   (`apps/api/src/dashboard-assets.ts`).
5. Under **Identifying and authorizing users**, add the **Callback URL**
   `https://<your-dashboard-domain>/dashboard/integrations/github` (the same
   page). GitHub requires the dashboard's `redirect_uri` to match a registered
   Callback URL exactly. Leave **Request user authorization (OAuth) during
   installation** cleared: the dashboard starts the user authorization itself,
   after GitHub returns the installation ID.
6. Clear **Active** under **Webhook**. This integration does not consume
   webhooks.
7. Under **Repository permissions**, grant the level selected above and leave
   all unrelated permissions at **No access**. For an App that organizations
   connect through the dashboard, also grant **Organization permissions →
   Members: Read-only** (see [Dashboard binding](#dashboard-binding-access-mode)).
8. Under **Where can this GitHub App be installed?**, select **Only on this
   account** for an owner-operated private App.
9. Select **Create GitHub App**.

GitHub's current UI and field descriptions are documented in
[Registering a GitHub App](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/registering-a-github-app).

## 2. Install it on selected repositories

From the new App's settings page:

1. Select **Install App** in the sidebar.
2. Select **Install** next to the user or organization that owns the target
   repositories.
3. Choose **Only select repositories**.
4. Select only the private repositories Cloud Harness needs, then finish the
   installation.

To operate across multiple accounts or organizations (e.g. a personal account
and several organization workspaces), install the same GitHub App on each
target account or organization. A single principal can bind multiple concurrent
installations in the operator dashboard; the runner automatically selects the
correct installation matching the repository owner (`owner/repo`) when minting
tokens.

Use **All repositories** only when that broader and future access is an
explicit owner decision. GitHub documents this flow in
[Installing your own GitHub App](https://docs.github.com/en/apps/using-github-apps/installing-your-own-github-app).

## 3. Collect the App ID, installation ID, and private key

Cloud Harness requires three values together:

- **App ID**: copy the numeric **App ID** from the App settings page. Do not use
  the Client ID.
- **Installation ID**: from **Install App**, open **Configure** for the installed
  account. The numeric final segment of the installation settings URL is the
  installation ID. GitHub also exposes it as `id` from authenticated App
  endpoints such as `GET /repos/{owner}/{repo}/installation`; see the
  [GitHub Apps REST reference](https://docs.github.com/en/rest/apps/apps#get-a-repository-installation-for-the-authenticated-app).
- **Private key**: under **Private keys**, select **Generate a private key** and
  save the downloaded PEM file securely. GitHub retains only the public half,
  so the downloaded file cannot be recovered later.

Private keys do not expire automatically. Protect, rotate, and revoke them as
long-lived secrets. GitHub's [private-key guidance](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/managing-private-keys-for-github-apps)
recommends a key vault or protected file instead of hardcoding the key.

## 4. Configure a production deployment

Production Compose mounts `/etc/cloud-harness-mcp` read-only into the runner at
`/run/cloud-harness-secrets`. Install the PEM on the host without printing it:

```bash
sudo install -d -m 700 -o root -g root /etc/cloud-harness-mcp
sudo test ! -e /etc/cloud-harness-mcp/github-app-private-key.pem && \
sudo install -m 600 -o root -g root \
  /absolute/path/to/downloaded-github-app-key.pem \
  /etc/cloud-harness-mcp/github-app-private-key.pem
```

The `test` command intentionally stops a first-install procedure rather than
overwriting an existing active key. If the destination already exists, follow
[Rotate or revoke a key](#rotate-or-revoke-a-key) and install the replacement
under a new filename. Then edit the root-owned runtime file with
`sudoedit /etc/cloud-harness-mcp/runtime.env` and add:

```dotenv
GITHUB_APP_ID=123456
GITHUB_APP_INSTALLATION_ID=78901234
GITHUB_APP_PRIVATE_KEY_FILE=/run/cloud-harness-secrets/github-app-private-key.pem
```

Replace both example IDs. The private-key path is the **runner container path**,
not the host path. Do not paste the PEM contents into the runtime file. The
supported `GITHUB_APP_PRIVATE_KEY` fallback is less safe and should be used only
when a file mount is unavailable. When both forms are present, the `_FILE`
value wins.

All three values must resolve successfully. If an ID or both key forms are
absent, the runner treats GitHub App access as disabled. If `_FILE` is set but
the target cannot be read, the runner fails during startup instead. Restart
through the maintained [deployment workflow](deployment.md#deploy-a-release)
so the runner reloads the configuration. Validate Compose without rendering
secrets to the terminal:

```bash
sudo docker compose \
  -f compose.yaml \
  -f compose.production.yaml \
  config --quiet
```

Do not paste `docker compose config` output into logs or support requests; it
may contain resolved environment values.

## Dashboard binding (Access mode)

In `cloudflare-access` and `oidc` modes each principal binds its own
installations from the dashboard GitHub page. Binding grants the principal
every repository of the installation, so it requires proof that the
principal's GitHub user owns that installation's account, not just a valid
setup link (issue #640). The dashboard therefore runs a GitHub App user
authorization (OAuth with PKCE) before every binding, for fresh installs and
for an App that was already installed on the account:

1. **Connect GitHub App** opens GitHub's install page with a one-time setup
   `state`. GitHub returns `installation_id`, plus `state` after a new
   installation. For an account that already has the App, GitHub shows
   **Configure**, and after saving it returns only `installation_id`; the
   dashboard then offers **Verify with GitHub** instead of discarding the
   callback.
2. The dashboard asks the runner to start a user authorization for that
   installation and sends the browser to GitHub's authorize page. The runner
   keeps the PKCE verifier and a hash of a per-browser nonce cookie; the
   one-time authorization `state` is bound to the principal and that browser
   and expires after 10 minutes.
3. GitHub returns `code` and `state` to the Callback URL. The runner redeems
   the code with the client secret and PKCE verifier, then requires that the
   installation appears in `GET /user/installations` for that GitHub user and
   that the user is the personal account itself or an active **owner** of the
   organization (`GET /user/memberships/orgs/{org}`). Organization membership
   alone is refused. Only then does the App JWT verify the installation and
   record its repositories. The user token is used for those calls and then
   revoked at GitHub (`DELETE /applications/{client_id}/token`, best effort);
   it is never stored, logged, or sent to the browser. A GitHub rate limit
   during the ownership check is reported as a retryable failure, not as "not
   an owner".

The executable owners are `apps/runner/src/github-user-authorizer.ts`,
`apps/runner/src/github-binding-service.ts`, and the BFF routes in
`apps/api/src/dashboard-control-router.ts`.

Binding needs these runner values in addition to the App ID, private key, and
`GITHUB_APP_SLUG`. Copy the **Client ID** from the App settings page, and
generate a **client secret** there (GitHub shows it once):

```dotenv
GITHUB_APP_CLIENT_ID=Iv23exampleclientid
GITHUB_APP_CLIENT_SECRET_FILE=/run/cloud-harness-secrets/github-app-client-secret
```

Install the client secret on the host the same way as the private key (root
owned, mode `600`, under `/etc/cloud-harness-mcp`). The client secret is
runner-only: Compose blanks it for the API service and
`scripts/verify-compose-boundaries.mjs` enforces that. Without both values the
dashboard reports that GitHub user authorization is unavailable and binds
nothing.

An organization owner must perform the binding, and the App needs the
**Members: Read-only** organization permission so GitHub discloses the owner
role; without it GitHub refuses the membership check and the dashboard says
so. Reconcile keeps re-verifying the bound installation with the App JWT and
does not need the user again.

### Upgrade notes and reclaiming a binding

Releases before this change bound an installation to whichever principal held
a valid setup link, without proving that the principal's GitHub user owned the
account. Those bindings are **not user-verified** and are not blocked: they keep
working, and `reconcile` keeps refreshing them with the App JWT. To move or
remove one:

- **The real owner reclaims it.** Sign in to the dashboard as the identity that
  should hold it, click **Connect GitHub App** (or **Verify with GitHub** after
  a Configure round trip), and sign in to GitHub as the personal account or an
  organization owner. When the proof passes, the binding held by the other
  principal is replaced in one transaction: its grants are removed and the
  audit log records `github.rebound` with both principal IDs (never a token) for the new holder,
  and the previous holder's audit shows `github.unbound` with the reason `rebound` and the account login
  (never the new holder).
  A wrong GitHub user is refused and the existing binding stays; the attempt is
  audited as `github.bind_refused` with the installation ID and error code only. A replayed,
  expired, or foreign authorization state is audited the same way with the code and `stage: state`
  (never the state), and the refusal does not delete the owner's pending state.
- **An operator removes it.** Disconnect the installation from the holding
  identity's dashboard, or uninstall the App on GitHub and let that identity
  reconcile (the installation becomes `uninstalled`).

Before upgrading a multi-principal (`cloudflare-access` or `oidc`) deployment,
set `GITHUB_APP_CLIENT_ID` and `GITHUB_APP_CLIENT_SECRET[_FILE]` for the runner
and register `https://<your-dashboard-domain>/dashboard/integrations/github` as
the App's **Callback URL**. Until both are set the runner logs a startup
warning, `GET /dashboard/api/v1/github` reports
`userAuthorizationConfigured: false`, and both dashboards disable **Connect
GitHub App** and **Verify with GitHub** with an explanation instead of sending
users to GitHub. Already-bound installations keep working.

## Connect your GitHub user (members)

In `cloudflare-access` and `oidc` deployments a member who does not own the
organization, and so cannot bind its installation, can connect their own GitHub
user instead: **Integrations → GitHub → GitHub user → Connect as GitHub user**.
It uses the same App, Callback URL, client ID and secret as binding, and needs
no App setting beyond them: the runner requests `offline_access` for each
authorization, which GitHub documents as returning an expiring token and a
refresh token even when the App is not set to expire user tokens. It does not
need **Members: Read-only**, which only the owner binding uses. The stored token
requires the runner's `SECRET_KEYRING_FILE`; without it Connect reports that the
service is unavailable. `oidc` instances have no dashboard, so member onboarding
there is not covered yet (issue #655).

What it changes:

- Repository operations use the person's own access. For a github.com
  repository the runner tries the principal's installation binding first, then
  the user token when the repository owner has an installation of this App that
  the user can reach, then (only for a principal with no user authorization or
  one that disconnected it) the operator-supplied fallback secret.
- It is final once chosen. A repository the person cannot access, a read-only
  member's push, a SAML refusal, or a provider outage is reported as is; the
  runner never retries with an App token or a fallback secret. If no
  installation of the owner is reachable for the user, no credential applies
  (public repositories still clone) and `github_action` returns
  `REPOSITORY_OPERATION_NOT_AUTHORIZED`: an owner of that account must install
  the App.
- The card shows `@login` with a `connected` badge and the **Renewal date** (when
  the refresh token stops working), a `revoked` badge with the reason, or a
  **Connect as GitHub user** button when there is no authorization.
  **Reconnect** and **Connect as GitHub user** are the same authorization.
  **Disconnect** revokes the access token at GitHub (never the user's grant of
  the App) and returns the principal to the fallback lane.
- When GitHub refuses to renew the authorization (the person revoked the App on
  GitHub, or the refresh token expired) the status becomes `revoked` and every
  operation that needs a GitHub credential fails with
  `GITHUB_USER_AUTHORIZATION_REQUIRED` until the person reconnects or
  disconnects. A fallback secret never takes over.
- A GitHub organization that enforces SAML single sign-on refuses the token per
  organization until the person starts an SSO session for it; the error names
  `https://github.com/orgs/<org>/sso`. Nothing is revoked, and other
  organizations keep working.
- `github_repositories_list` (and **All accessible repositories** on the
  dashboard GitHub page) lists what the bound installations and the connected
  user reach, limited to the user's own access while the user is connected, and
  names the user's account and public organization memberships that no
  reachable installation covers. Nothing outside an installation can be listed;
  see [MCP semantics](mcp-api.md).

Security properties, storage, and residual risk (one stored credential spans
every repository the App is installed on and the user can access) are in the
[security model](security/executor-and-repositories.md#github-user-authorization-member-access).

## Local Compose testing

For a local test, keep the PEM outside the repository and mount it only into
the runner. Create a private Compose override outside the checkout, for
example `/absolute/private/path/compose.github-app.yaml`:

```yaml
services:
  runner:
    volumes:
      - /absolute/private/path/github-app-private-key.pem:/run/cloud-harness-secrets/github-app-private-key.pem:ro
```

Protect the host file with `chmod 600`, set the same three environment values
in the ignored local runtime file, then include the override in Compose calls:

```bash
docker compose \
  -f compose.yaml \
  -f /absolute/private/path/compose.github-app.yaml \
  up -d runner api ingress
```

Use the same `-f` arguments when stopping this local stack. Never add the PEM,
override, or runtime environment file to Git.

## 5. Verify private repository access

Verification is a live GitHub operation. Use a disposable repository or branch
and a credential-free URL such as `https://github.com/OWNER/REPOSITORY.git`:

1. Call `workspace_open` through an authenticated MCP client.
2. Confirm `workspace_status`, `files_list`, and `git_fetch` work without a
   credential appearing in the remote URL, logs, or tool results.
3. If write access is intended, create a disposable branch and push a harmless
   commit. Do not test against a protected default branch.
4. Close the workspace with `workspace_close`.

A successful public-repository test does not prove the App is configured. A
successful private clone proves read access only; it does not prove push access.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| GitHub App access appears disabled | Confirm both IDs and one key form are present in the runner's runtime environment, then restart the runner. |
| Runner fails while reading the key | Confirm the environment uses the container path, the production mount exists, and the host PEM is root-owned with mode `600`. |
| Repository not found or clone returns `404` | Confirm the App is installed on the repository's owning account and that the repository is included in **Only select repositories**. |
| Token minting returns `UNAVAILABLE` | Recheck App ID versus Client ID, installation ID, PEM/App pairing, key revocation, and runner DNS/egress to `api.github.com`; Git transport also needs `github.com`. |
| Clone works but push returns `403` | Change `Contents` to **Read and write**, approve the changed installation permission, and check branch/ruleset restrictions. |
| A push touching `.github/workflows/` fails | Add **Workflows: Read and write** only if modifying workflow files is intended, then approve the updated installation permission. |
| `github_action` returns `GITHUB_PERMISSION_MISSING` / `403 Resource not accessible by integration` | Confirm **Contents: Read-only** first: an action-scoped token always carries `contents: read`, and an installation without it fails the mint before `gh` runs. Otherwise add **Issues: Read and write** (issue, comment, and label actions) or **Pull requests: Read and write** (pull-request actions) to the App, approve the changed installation permission, then reconcile the installation. `workspace_capabilities` reports the granted level per scope. |
| `pr_merge` returns `GITHUB_PERMISSION_MISSING` naming `contents:write` | Merging needs **Contents: Read and write** on the App installation in addition to **Pull requests: Read and write**. Grant it, approve the changed permission, then reconcile the installation. Merging a PR that edits `.github/workflows/**` additionally needs the App's **Workflows** permission, which the merge token does not request. Branch protection that blocks the merge is a different error, `GITHUB_MERGE_BLOCKED`. |
| A write fails while clone and push still work | Expected when only `Contents` is granted: Git access and `gh` authentication do not imply issue or pull-request permissions. Configure an operator `GH_TOKEN`/`GITHUB_TOKEN` (owner-bearer) or a per-principal global runtime secret (Access mode) only as the documented fallback, not instead of the App grant. |
| `gh` inside a workspace reports no authentication | The runner-environment fallback credential never enters an executor; create a global runtime secret named `GH_TOKEN` or `GITHUB_TOKEN` for the workspace's principal and open a workspace with egress. |
| Dashboard says GitHub user authorization is unavailable | Set `GITHUB_APP_CLIENT_ID` and `GITHUB_APP_CLIENT_SECRET_FILE` (or `GITHUB_APP_CLIENT_SECRET`) for the runner and restart it. If GitHub instead reports a Callback URL mismatch, register `https://<your-dashboard-domain>/dashboard/integrations/github` as a **Callback URL** on the App. |
| Binding refused: "Your GitHub account cannot access installation …" or "Only the owner of the GitHub account …" | GitHub signed in a different user. Sign out of GitHub or switch accounts to the installation's personal account (or an organization owner), then use **Connect GitHub App** again. |
| Binding refused: "GitHub did not confirm that you are an owner of the … organization" | An organization owner must connect it, and the App needs **Members: Read-only** under organization permissions; approve the changed permission on the installation, then connect again. |
| Dashboard disables Connect and says GitHub user authorization is not configured | The runner has no `GITHUB_APP_CLIENT_ID` / `GITHUB_APP_CLIENT_SECRET`. Set both, register the Callback URL above, and restart the runner. |
| An installation shows under the wrong identity, or you cannot reach it | Reconnect it as the proven owner (see Upgrade notes above): the binding moves to you and the audit log records `github.rebound`; the previous holder's audit shows `github.unbound`. |
| Operations fail with `GITHUB_USER_AUTHORIZATION_REQUIRED` | GitHub no longer accepts the person's saved authorization (revoked App, or expired refresh token), or the refresh token was lost to a runner crash during renewal. Reconnect in **Integrations → GitHub → GitHub user**, or Disconnect to use the fallback secret again. |
| A member's clone or `github_action` is refused with a SAML single-sign-on message | The organization enforces SAML. Open `https://github.com/orgs/<org>/sso` as that GitHub user to start a session, then retry; if GitHub still refuses, revoke the App under github.com/settings/applications and connect again. |
| `github_action` returns `REPOSITORY_OPERATION_NOT_AUTHORIZED` for a connected member | The owner of the repository has no installation of this App that the member's GitHub user can reach. Ask an owner of that account to install the App. |
| A member's GitHub operations fail with a non-retryable `UNAVAILABLE` naming `GITHUB_APP_CLIENT_ID`, `GITHUB_APP_CLIENT_SECRET` and `SECRET_KEYRING` | The runner holds a `connected` authorization but lost its OAuth client credentials or keyring, so it fails closed: no fallback secret is used and Disconnect is unavailable. Restore the configuration and restart the runner; nothing needs reconnecting. |

The broker deliberately returns a sanitized error instead of GitHub's raw
credential-bearing response. Use GitHub's installation settings and runner
health logs for diagnosis; never enable logging that prints tokens or PEM data.

## Rotate or revoke a key

1. Generate a second private key in the GitHub App settings. GitHub does not
   allow deletion of an App's only private key, so create the replacement
   before revoking the old key.
2. Choose a new unique filename and confirm it does not already exist. For
   example:

   ```bash
   sudo test ! -e /etc/cloud-harness-mcp/github-app-private-key-20260817T081500Z.pem && \
   sudo install -m 600 -o root -g root \
     /absolute/path/to/replacement-github-app-key.pem \
     /etc/cloud-harness-mcp/github-app-private-key-20260817T081500Z.pem
   ```

3. Update `GITHUB_APP_PRIVATE_KEY_FILE` to the corresponding runner path,
   restart the runner, and repeat the private clone and leak check.
4. Revoke the old key in GitHub only after the replacement succeeds, then
   remove the exact superseded host file.

For a suspected compromise, generate and activate a replacement immediately.
If that cannot be done safely, uninstall the App from the affected account to
contain access before rebuilding the integration. Review the installation's
repository selection and permissions as part of the incident response.

## Configuration authority

The maintained environment names and production mount are owned by the
environment template, [`apps/runner/src/config.ts`](../apps/runner/src/config.ts),
[`packages/contracts/src/config.ts`](../packages/contracts/src/config.ts), and
[`compose.production.yaml`](../compose.production.yaml). Repository token
scoping is implemented by
[`apps/runner/src/github-app-broker.ts`](../apps/runner/src/github-app-broker.ts).
Fallback resolution is implemented by
[`apps/runner/src/github-credential-fallback.ts`](../apps/runner/src/github-credential-fallback.ts).
