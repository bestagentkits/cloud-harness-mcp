# Executor and repository security

Part of the [security model](../security-model.md).

## Executor and repository controls

Executors run as a non-root UID with a read-only root filesystem, dropped
capabilities, `no-new-privileges`, bounded CPU/memory/PIDs/file descriptors,
bounded per-operation and aggregate retained output, bounded operation-handle
counts, and TTL cleanup. Only the workspace repository mount is writable.

The shipped default executor network profile is `dependency-access`, so a
workspace can reach the GitHub API and the bundled `gh` CLI without an explicit
request. `network-none` is the per-workspace or instance-wide opt-out that
blocks all executor egress, including dependency installation and networked
repository commands. The dashboard Settings page owns that instance-wide default
through dashboard-only internal runner operations; it is instance state rather
than principal state, so in a deployment that serves more than one principal any
authenticated dashboard principal can change the posture of future workspaces.
The same boundary covers the **Workspace limits & lifecycle** settings (the
per-principal active-workspace quota, idle and wall TTLs, and recoverable
grace): any authenticated dashboard principal with a valid CSRF token can
change them for the whole instance, each change is audited as
`settings.workspace_lifecycle.changed`, and no MCP tool reads or writes them.
Raising the quota multiplies the per-executor resource ceilings a principal can
hold; a zero grace is accepted only with an explicit acknowledgement, and
auto-close still retains unsaved work. That matches the single-owner threat
model this harness is built for; a multi-tenant deployment needs an admin gate
on the settings mutation before it can rely on per-principal policy. The `dependency-access` profile is enforced below MCP
tool policy: the executor attaches only to a dedicated managed Docker bridge
(`chm-egress0`) with inter-container communication disabled and Docker's
default masquerade off, and a transactional host firewall (installed via a
single `iptables-restore` commit and verified through an ephemeral
`NET_ADMIN`-only network-guard container) permits only public DNS and public
TCP 80/443. The managed jump is the first rule of both `INPUT` and
`DOCKER-USER` in the `filter` table (rules in `mangle` and `raw` do not count
toward that order, since `filter` makes the accept or reject decision), and forbidden destination classes — loopback-to-host,
Docker/control-plane, RFC 1918, carrier-grade NAT, link-local, and
cloud-metadata (`169.254.169.254`) — are rejected before the allowed ports.
IPv6 is disabled on the bridge. The runner attests the Docker network and the
exact ordered host ruleset before every dependency executor start and during
periodic reaper reconciliation. When the only defect is that another host
service (Tailscale's `ts-input`/`ts-forward` jumps, for example) inserted a rule
ahead of a managed jump, the runner moves that existing managed jump back to the
head of its chain through the same network-guard image, in one atomic
`iptables-restore --noflush` transaction that deletes and re-inserts the jump by
rule spec, and attests the fresh ruleset again. It never adds, edits, or
removes any other rule. Moving the managed `INPUT` jump cannot widen access,
because its chain only rejects. Moving the bridge `DOCKER-USER` jump cannot
widen bridge access beyond the attested egress policy, though it lets that
policy's public DNS and TCP 80/443 accepts run before a foreign rule that
would have dropped them.
Moving Docker's unconditional `FORWARD -j DOCKER-USER` jump, however, also puts
any operator rule kept in `DOCKER-USER` ahead of the foreign chain for
non-bridge traffic, so keep host-wide accept rules out of `DOCKER-USER` on a
host that runs such a service; a ruleset that would not attest after that move is left
untouched, and a jump that vanished since the probe fails the transaction
unchanged. Because the readiness check and reaper run the same attestation,
they may perform this repair, and a service that keeps re-asserting its own
head position (Tailscale's default netfilter mode) is moved behind again on
each attestation. On any other observed drift it
fences the workspace to
`NETWORK_QUARANTINED`, stops the executor, and retains its data for recovery
after policy reconciliation. An attestation that could not observe the host at
all (the probe container timed out, exited non-zero or printed nothing, or
Docker could not inspect the network) is not drift: the reaper and startup
reconciliation re-attest once, immediately and
through the same serialized attestation queue, and fences only if that second
attempt also fails, recording both reasons. A violation the probe did observe is
fenced on the first attestation, so the confirmation never delays quarantine of
real drift, and a persistent probe failure still fails closed within one extra
probe. If attestation is unavailable the profile fails
closed (`DEPENDENCY_EGRESS_UNAVAILABLE`) and never falls back to broad bridge
egress. `dependency-access` is not an allowlisted proxy or DLP boundary: it
still permits exfiltration and callbacks to public endpoints. Production
enforcement targets Linux with the Docker iptables backend; the host firewall
is a trusted operator-owned control outside the executor's authority.

Repository opening accepts only credential-free HTTPS URLs on configured
hosts and rejects a host if any resolved address is private, loopback, or
link-local, including the same address written as IPv4-mapped IPv6
(`::ffff:10.0.0.5`). The clone helper disables
hooks, recursive submodules, tag downloads, redirects, and LFS smudging.
Repository code is never evaluated by the runner during clone.

Optional GitHub App credentials remain in the runner. Access GitHub SSO never
grants repository access. A separate principal-bound App installation and
verified repository grant authorize private Git operations, or a member's own
GitHub user authorization where one is connected (see
[GitHub user authorization](#github-user-authorization-member-access)).
Short-lived, repository-scoped tokens (or the user token) are supplied over
stdin only to ephemeral clone, fetch, or push helpers; the stored remote stays
credential-free and the helper's launch environment never receives a token.
Remote fetch/pull first stage outside the
executor and import without network or credentials. Push first stages a bare
snapshot without credentials, then uses a separate networked helper. Transfer
directories and helper containers are removed after the operation.

#### Binding an installation to a principal

Binding grants the principal every repository of an installation, so a valid
Harness setup `state` is not enough: GitHub drops it when an already-installed
App is configured, and a state proves only which principal started the flow,
not that its GitHub user owns the installation. Every binding therefore runs a
GitHub App user authorization (OAuth with PKCE). The runner keeps the PKCE
verifier and the OAuth client secret; the one-time authorization `state` is
stored hashed, expires after 10 minutes, and is consumed only by the principal
that created it and by the browser holding the BFF's HttpOnly nonce cookie (the
runner stores the nonce's SHA-256). With the user's token the runner requires
the installation in `GET /user/installations` and ownership-level proof: the
personal account itself, or an active organization owner. Organization
membership alone is refused. The App JWT then verifies the installation, and
the user token is revoked at GitHub (`DELETE /applications/{client_id}/token`,
best effort) without ever being stored, logged, or returned. A
wrong-principal, wrong-browser, expired, or replayed state is refused before
any GitHub call. The browser nonce lives in a per-flow `__Host-` cookie named
after a digest of the authorization `state`, so two authorizations in two tabs
do not overwrite each other. A refused attempt is audited as
`github.bind_refused` with the installation ID and error code only; a refused authorization state
(replay, expiry, another principal or browser) is audited with the code and `stage: state`, never the
state value, and is not deleted by the refusal. The
executable owners are
[`apps/runner/src/github-user-authorizer.ts`](../../apps/runner/src/github-user-authorizer.ts)
and [`apps/runner/src/github-binding-service.ts`](../../apps/runner/src/github-binding-service.ts).
The OAuth client secret follows the App key boundary: runner-only, blanked for
the API and enforced by
[`scripts/verify-compose-boundaries.mjs`](../../scripts/verify-compose-boundaries.mjs).

Bindings created before this check existed were not user-verified. They are not
blocked or migrated, and `reconcile` keeps verifying them with the App JWT only.
A user whose authorization proves ownership of the installation (the personal
account, or an active organization owner) may take over a binding held by
another principal: the runner replaces it in one transaction, removes the
previous holder's grants, and audits `github.rebound` with the new principal
and the replaced principal's ID (never a token). The replaced principal's own audit shows
`github.unbound` with the reason `rebound` and the account login, in the same transaction and without
naming the new holder. This is how the real owner
recovers an installation that an unverified binding locked out; a wrong GitHub
user cannot, and the attempt is refused and audited. An operator can also
disconnect a binding from the holder's dashboard. See
[GitHub App private repositories](../github-app-private-repositories.md#upgrade-notes-and-reclaiming-a-binding).

#### Operator-supplied GitHub credential fallback

A GitHub App is optional. When no App repository token can be minted, Git and
`github_action` operations fall back to an operator-supplied GitHub credential,
resolved in this order:

1. `GH_TOKEN`, then `GITHUB_TOKEN`, from the runner process environment (each
also accepting a `_FILE` form); then
2. an active global runtime secret named `GH_TOKEN`, then `GITHUB_TOKEN`, held by
the requesting principal.

The environment source is honored **only** in `owner-bearer` mode. In
the multi-principal `cloudflare-access` and `oidc` modes it is refused entirely, because a
single operator-wide credential must never stand in for a different
principal's App grant; those deployments use the per-principal secret instead.
Values that cannot be GitHub credentials (shorter than 20 characters or
containing whitespace) are ignored, so an unrelated environment variable or
secret cannot be sent to GitHub as a token. Resolved credentials are registered
with the ingest-time redactor. The owning resolution logic and its tests are
[`apps/runner/src/github-credential-fallback.ts`](../../apps/runner/src/github-credential-fallback.ts)
and
[`apps/runner/test/github-credential-fallback.test.ts`](../../apps/runner/test/github-credential-fallback.test.ts).

In the multi-principal modes this fallback is eligible only for a principal that
has no GitHub user authorization or disconnected it. A `connected` principal
uses the user token lane, and a `revoked` one gets
`GITHUB_USER_AUTHORIZATION_REQUIRED`; the secret never stands in for either (see
[GitHub user authorization](#github-user-authorization-member-access)).

This fallback is deliberately weaker than an App token: a personal access token
is not scoped to one repository and cannot be bounded by an installation grant,
so prefer the narrowest fine-grained token, or a GitHub App where one is
practical.

#### GitHub user authorization (member access)

In `cloudflare-access` and `oidc` modes a member can connect their own GitHub
user from Dashboard → Integrations → GitHub → GitHub user, so repository access
follows what that person can reach instead of an installation binding they do
not own or a shared personal access token. It is a second `purpose` of the same
authorization flow as binding (PKCE, one-time `state` bound to the principal and
browser, per-flow `__Host-` cookie). The purpose is read only from the stored
server-side state, never from the URL or body, so a `bind` state cannot be
replayed as `user`. The `user` purpose requests `scope=offline_access`, which
GitHub documents as returning an expiring access token and a refresh token even
when the App is not configured for expiring tokens, so no App setting is
required. It does no organization-owner proof and does not need **Members:
Read-only**. Connect fails closed when GitHub's response lacks the refresh
token or either lifetime.

**Credential selection.** For a github.com repository the runner resolves, in
order: the principal's installation token (a binding, unchanged); then the user
token; then the legacy fallback. The stored status decides the lane, not
whether token material exists:

| Stored status | Resolution for a repository the binding does not cover |
| --- | --- |
| none, or `disconnected` | Legacy `principal-global-secret` lane, if configured. |
| `connected` | User-token lane, terminal. |
| `revoked` | `GITHUB_USER_AUTHORIZATION_REQUIRED`, even when a fallback secret exists. |

Only an explicit Disconnect moves `revoked` to `disconnected`, and only a
successful `user` authorization moves either back to `connected`, so the lane
changes by the person's action, never as a side effect of GitHub refusing a
token. A person with no user authorization keeps the legacy lane exactly as
before.

- **Owner pre-check.** The user token is used only when the repository owner has
  a GitHub App installation in `GET /user/installations` (filtered to this App,
  cached for a short time per principal). That is an owner-level check, not a
  per-repository listing, so GitHub decides repository access and the person's
  own rate limit is spared. When the owner is unreachable, no credential is
  used: a public repository still clones anonymously, `github_action` returns
  `REPOSITORY_OPERATION_NOT_AUTHORIZED`, and the legacy fallback secret is not
  consulted. This is terminal too: a failed anonymous clone is not retried with
  an App token.
- **Workspace repository only.** A user token acts on the repository recorded
  for the workspace and nowhere else, though the person may reach many. Every use
  (the clone, fetch, and push URLs, the reconcile probe, `GH_REPO` for
  `github_action` and `github_read`, and the owner pre-check) is derived from the
  workspace record, never from a caller's input, a remote or URL in the checkout,
  or `.git/config`: `git_fetch`, `git_pull`, and `git_push` accept only
  `remote: origin`, and the token-holding helpers get no checkout. Because a
  review thread is addressed by a global node ID, `pr_review_reply`,
  `pr_review_thread_resolve`, and `pr_review_thread_unresolve` first confirm that
  the thread belongs to `GH_REPO` and refuse otherwise.
- **Terminal lane.** Once selected, the outcome is final. A 403, 404, SAML
  enforcement, refresh failure, read-only member's push, or provider outage
  never switches to an App token, a PAT, or the runner environment. Clone, fetch,
  push, `github_action`, and `github_read` share the rule (the reconcile probe
  has no recovery retry).
  The only retry is one recovery of the same lane: on a 401 the runner reads the
  current token (refreshing if that is what the rejection means) and repeats the
  request once. A second refusal is final.
- **No PAT or App fallback after revocation.** A fallback secret is never a
  recovery path for a refused user token.
- **Capabilities.** `workspace_capabilities` and the fallback helpers account for
  a connected authorization rather than advertising a secret that would not be
  used. App-only actions such as repository creation stay App-only.
- **SAML single sign-on** is a state of one organization. GitHub's refusal is
  returned per request as `GITHUB_PERMISSION_MISSING` naming that organization's
  SSO page, and revokes nothing; other organizations keep working.
- **`oidc` onboarding** has no dashboard to connect from and is out of scope here
  (tracked in #655).

**Storage.** One row per principal in `github_user_authorizations` (a runner
metadata table; `principal_id` is unique, with `ON DELETE RESTRICT` so deleting a
principal must remove the row explicitly). `github_user_id` is not unique: a
person can be two principals, and attribution comes from audit by principal plus
GitHub user ID. The access and refresh tokens are sealed together as one
`SecretKeyring` envelope bound to the principal and the row's `generation`, so a
ciphertext moved to another principal or generation fails to decrypt. The row
keeps only non-secret status, login, reason code and expiries once revoked or
disconnected; the envelope is cleared. Every write is a compare-and-swap on
`generation` and no transaction spans a GitHub request, so a refresh finishing
after a Disconnect cannot restore the credential, a stale 401 cannot revoke a
newer authorization, and refresh is single-flight per principal. A token is
renewed shortly before it expires. `secrets:rekey` re-encrypts the row without
changing `generation`, so an in-flight refresh still wins its swap. The
authorization store is built before the secret store, so a key version the
keyring lacks disables every secret surface instead of letting a global-secret
credential stand in for a token that cannot be opened. The same fail-closed rule
covers a runner that holds a `connected` row but lacks the OAuth client
credentials or the keyring: every GitHub credential request returns a
non-retryable `UNAVAILABLE` naming `GITHUB_APP_CLIENT_ID`,
`GITHUB_APP_CLIENT_SECRET` and `SECRET_KEYRING`, no PAT is used, and Disconnect
is unavailable until the configuration is restored. Connecting without a
keyring likewise returns a non-retryable `UNAVAILABLE`.

**Revocation and loss.** GitHub refusing the refresh token (`bad_refresh_token`)
or an expired refresh token revokes (`revoked`, with a reason code). Disconnect
revokes the access token with `DELETE /applications/{client_id}/token`, best
effort, and never calls `…/grant`, which would remove the user's whole
authorization of the App. If the runner crashes after GitHub rotates the refresh
token but before the row is written, that refresh token is lost and the person
reconnects; this is accepted. Audit entries are `github.user_authorized` (login,
GitHub user ID), `github.user_authorization_revoked` (reason code) and
`github.user_disconnected`; there is no per-refresh entry and no token material
anywhere in audit, logs, results, errors, or API responses. User tokens used by
an operation, before and after a refresh, are also redacted from helper output.
A Disconnect voids every authorization completion in flight: one that loses
that race revokes the token pair it just received at GitHub, stores nothing, and
asks the person to start the connection again. Write
`github_action` entries and clone failures name the credential as
`credentialSource` (`github-app`, `github-user`, `principal-global-secret`,
`runner-environment`, `none`), never the token.

**Residual risk.** One stored credential spans every repository in the
intersection of what the App is installed on and what the user can access, for up
to 8 hours per access token (the refresh token extends it until it expires or
is revoked). GitHub's `repository_id` narrowing exists only on the code exchange,
not on refresh, and is ignored when the user or App cannot access that
repository. The documented position is therefore that there is no documented way
to narrow a shared stored credential for each helper call, not that user tokens
can never be narrowed. A token also carries the person's own permissions, so a
member who can push to a repository the App is installed on can push through the
harness. The executable owners are
[`apps/runner/src/github-user-authorization-service.ts`](../../apps/runner/src/github-user-authorization-service.ts),
[`apps/runner/src/github-user-authorization-store.ts`](../../apps/runner/src/github-user-authorization-store.ts),
[`apps/runner/src/github-user-authorizer.ts`](../../apps/runner/src/github-user-authorizer.ts),
[`apps/runner/src/github-user-lane.ts`](../../apps/runner/src/github-user-lane.ts),
and the selection in
[`apps/runner/src/workspace-service.ts`](../../apps/runner/src/workspace-service.ts).

### Owner-scoped repository cache isolation

When repository caching is enabled (`enableRepoCache: true`):

1. Bare repository caches are stored under `repoCacheRoot` partitioned strictly by the authenticated principal's opaque ID (`<repoCacheRoot>/<principalId>/...`). Cross-principal cache access is structurally impossible.
2. Cache initialization uses ephemeral helper containers that mount the owner's cache directory writable (`:rw`) to clone the bare repository mirror. Once READY, existing mirrors are referenced without ongoing background synchronization.
3. Initial workspace checkouts mount the cache directory strictly read-only (`:ro`) in the clone helper and use `git clone --reference-if-able <cache> --dissociate <workspace>`. The `--dissociate` flag copies referenced objects into the workspace repository during creation, severing any ongoing link to the shared object store before the executor starts.
4. Checkouts are fully independent and writable only to their own workspace; no writable Git state is ever shared across workspaces or principals.

### Multi-repository workspaces

A multi-repository workspace widens what one workspace holds, not who can
reach it. Every checkout shares the workspace's single executor, lease, owner,
and trust domain, and lives at `repos/<alias>/` under the one writable
workspace mount, so the executor restrictions and resource bounds above apply
unchanged and the checkouts share the workspace byte ceiling.

- **Per-repository brokering.** Each URL passes the repository opening policy
  before admission. Clone, fetch, push, and GitHub helpers resolve the target
  repository from the runner's registry, never from caller input, and the
  trusted broker mints private-clone and push tokens for that repository URL
  only. No token is shared between checkouts or written into any of them.
- **Selector confinement.** A `repositoryId` on a file or search tool sets the
  worker's root to that checkout, which resolves every path and symlink, so the
  call cannot reach a sibling checkout. The worker root variables use reserved
  secret-name prefixes, so a runtime secret cannot override them. A scoped call
  refuses a checkout whose `repos/<alias>` entry is missing or is no longer a
  real directory, so a symlink swapped in by the executor is not followed.
  Command tools only start in the selected checkout.
- **`read-only` is policy, not isolation.** It refuses brokered writes for that
  repository (push, pushing finalize, recovery export, GitHub write actions)
  and clamps its advertised capabilities. Any process in the executor can still
  modify files and local Git state in every checkout, including a `read-only`
  one, and with `dependency-access` egress or an operator-injected
  `GH_TOKEN`/`GITHUB_TOKEN` could push by its own means. Do not group
  repositories of different sensitivity in one workspace on the strength of
  `read-only`.
- **No silent fallback.** Git-bound tools refuse an unselected call in a
  multi-repository workspace instead of defaulting to one checkout, so a commit
  or push cannot land in the wrong repository by omission. `skills_run`,
  `hooks_run`, and `hooks_activate` refuse the same way, so no
  repository-provided code runs from a repository the caller did not name.
  Lifecycle hook activations are bound to one repository, so an activation
  never runs in a sibling checkout whose manifest happens to match. Read-only
  discovery and memories default to the primary repository and name it in the
  result; guidance from several repositories is never merged into one context.
- **Adding and removing checkouts.** `workspace_repo_add` applies the open-time
  policy and clone path, so an added repository gets the same brokered,
  credential-free checkout. Both changes touch the host filesystem only at the
  canonical `repos/<alias>` path, verified host-side to be a real directory
  that resolves exactly there (never a symlink the executor swapped in) before
  any removal, and the removal stays confined to the jobs root. Because a
  recursive delete re-resolves each path it descends, the runner never
  changes `repos/` while anything in the workspace can write to it: the
  executor is paused from the last check through the change, and the change is
  refused (retryable `CONFLICT`) while a privileged command, transfer helper,
  or other container that mounts the tree runs, or with `UNAVAILABLE` when the
  executor cannot be paused. A pause that fails or times out is undone before
  the refusal, and the resume is retried; an executor still paused after a
  committed change is reported (`executorResumed: false`) rather than turning
  that change into a failure, and `workspace_recover` or a runner restart
  resumes it (`workspace_recover` rebuilds a `dependency-access` executor
  instead, so its running processes end). Only a paused container carrying this
  workspace's managed labels is resumed. Recovery refuses with a retryable
  `CONFLICT` while the runner itself holds the pause, and a pause or freeze is
  refused while a recovery is in flight, so no executor is resumed, restarted,
  or rebuilt inside a freeze. An add
  clones into a staging directory outside the executor's and the privileged
  and skill helpers' mounts (only the trusted clone, Git-transfer, and size
  helpers mount the workspace root) and moves it into place only while the
  path is still free, so a failed add removes only the directory it created;
  an existing path is refused rather than overwritten. At startup, after every
  helper container is gone, the runner removes the add and Git-transfer
  staging directories a crash left directly in a retained workspace,
  matching only real directories with the exact staging name. Remove refuses while the checkout
  holds work no remote has or anything runs inside it, and runs that check
  inside the paused window, so it cannot discard work the owner did not save.

Scoping and the write refusal are owned by
[`apps/runner/src/workspace-repositories.ts`](../../apps/runner/src/workspace-repositories.ts)
and [`apps/runner/src/workspace-service.ts`](../../apps/runner/src/workspace-service.ts);
the reserved prefixes by
[`packages/contracts/src/secret-policy.ts`](../../packages/contracts/src/secret-policy.ts).
The decision record is
[ADR 0009](../adr/0009-multi-repository-workspaces.md).

### Brokered GitHub actions

Authenticated GitHub operations (`pr_list`, `pr_view`, `pr_create`, `pr_update`, `pr_comment`, `pr_review_threads`, the review, reviewer, draft/ready, and merge actions listed in [`docs/mcp-api/github-tools.md`](../mcp-api/github-tools.md), `issue_list`, `issue_view`, `issue_create`, `issue_comment`, `issue_comment_update`, `label_create`, `issue_labels_add`, `issue_labels_remove`, `issue_update`, `issue_publish`) are executed through the `github_action` tool using an ephemeral helper container (`worker/gh-helper.sh`). Action-scoped tokens (`pull_requests: read|write`, `issues: read|write`, each also carrying `contents: read`) are minted by the runner from the trusted GitHub App installation, or resolved from the principal's GitHub user authorization or the operator fallback described above when no App token is available, and passed exclusively via `stdin`. A GitHub user token is not narrowed to an action scope: it carries the person's own permissions, and GitHub decides what the action may do. `pr_merge` and `pr_auto_merge_enable` additionally mint `contents: write`, and are refused with `GITHUB_PERMISSION_MISSING` naming both scopes when the token GitHub reports lacks it; they never widen any other action. Issue actions that take a number (`issue_view`, `issue_comment`, `issue_update`, `issue_labels_add`, `issue_labels_remove`, `issue_publish`) also ask for `pull_requests` at the same level, because every pull request is also an issue and `gh` resolves the number through `issueOrPullRequest`, which GitHub refuses for a pull request without that permission. That scope is optional: when the installation does not grant it, the runner mints the issues-only token instead, and GitHub's refusal on a pull request number (`Resource not accessible by integration`) is reported as `GITHUB_PERMISSION_MISSING` naming `pull_requests` and the matching `pr_*` action. The accompanying `contents: read` is required for the action to work at all: `gh` resolves repository metadata (such as `defaultBranchRef`) over the GraphQL API, and GitHub refuses those fields for a token narrowed to the action scope alone. The helper container runs read-only with dropped capabilities, and is forcibly removed on all exit paths in a `try/finally` block. The credential reaches the helper only over `stdin`: `gh-helper.sh` reads it and exports `GH_TOKEN` inside the helper process, so it is in that process's environment for the length of the call. It is never in the executor, the container's launch environment, `docker inspect`, the workspace filesystem or environment, a client result, or an audit payload.

The helper never mounts the workspace checkout. It runs as the executor's uid, so Git would trust a checkout written by repository-controlled code (`safe.directory` does not apply to a same-uid owner), and a read-only mount still lets Git read and act on `.git/config`. Every action therefore names its target through `GH_REPO` and explicit numbers or refs, and the helper starts in `/tmp`. As a second layer, `worker/gh-helper.sh` pins Git to a fixed configuration for any `git` that `gh` spawns while the token is held: `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CEILING_DIRECTORIES=/`, and `GIT_CONFIG_COUNT` entries (which outrank repository config) for `core.fsmonitor=false`, `core.hooksPath=/dev/null`, an empty `credential.helper`, and `http.followRedirects=false`. `test/integration/gh-helper.docker.test.ts` proves this against the real image with a hostile checkout.

The merge-train actions follow the same model with their own GitHub permission: `commit_status_get`/`commit_status_create` mint `statuses: read|write`, `check_runs_list` mints `checks: read`, and `workflow_runs_list`, `workflow_run_view`, `workflow_dispatch`, and `workflow_run_rerun_failed` mint `actions: read|write`, each beside `contents: read`. A dispatch runs workflow code the repository already holds on the named ref; it passes only string inputs and never a harness credential. The helper validates SHAs, refs, workflow identifiers, and run IDs before placing them in a REST path.

The read-only `commit_list`, `compare`, `release_list`, `tag_list`, and `ref_get` actions mint a `contents: read`-scoped token directly (no `pull_requests`/`issues` scope needed) and are reachable through either `github_action` or the non-destructive `github_read` tool, which shares this broker and helper so read-only calls do not carry `github_action`'s tool-level destructive annotation.

A `github_read` call may name its repository with `repository` instead of a workspace. That path changes only where the repository comes from, not who may read it: the reference is canonicalised to a credential-free `https://github.com/<owner>/<name>.git` URL, passes the same host allowlist and address check as `workspace_open`, and then runs through the same credential resolution as a workspace-bound read on every call, so a principal without a grant, or whose grant was revoked, is refused before any helper starts. "No executor" means no workspace record, clone, lease, or executor container; the same ephemeral, read-only `gh` helper container runs, without a workspace label, and startup reconciliation removes it like every other ephemeral helper. Write actions never take this path, cursors are bound to the principal and carry the repository's numeric GitHub id, and a coding agent's proxied `github_read` refuses a repository reference, so an agent stays confined to its workspace's repositories. A name is not an identity: GitHub redirects a renamed or transferred repository's old name to its new home, and the old name can later be registered by someone else. On this path the helper therefore resolves the name to GitHub's immutable numeric id in the same container, with the same credential, before the action runs, and refuses with `CONFLICT` when the name now resolves to another full name, instead of following the redirect. A cursor issued for one id never continues a different one. The runner accepts the id only from the first line of the helper's stderr, where the preflight writes it before any caller-supplied value can be echoed, and fails closed when a successful helper reports none. `code_search` narrows GitHub's code search to the bound repository: the caller's query may use only the `path:`, `language:`, `extension:`, and `filename:` qualifiers, with no boolean operators or unquoted parentheses, checked by the contract and again by the helper, backslashes are refused so no escape can make GitHub tokenise the query differently, and the helper itself places `repo:<owner>/<name>` first and refuses any result from another repository (or, on this path, with another numeric id). `batch_read` runs several `file_read` and `tree_list` reads in one helper container with one `contents: read` token: the helper resolves the revision to one commit and runs each item as a child of the same script, with its own temporary directory and its stderr kept out of the helper's own stderr, so an item can never forge the identity, download-cap, or id-changed markers the runner reads; the identity preflight and re-check bracket the whole batch under one deadline from the helper's start, a batch with no time left for the re-check fails retryably rather than returning unverified output, and an item that reports another commit fails the batch closed. The preflight and the `repository_info`, `tree_list`, `code_search`, and `batch_read` actions are reads with the same `contents: read` (or lower) token; they print selected fields only, never the raw repository object or the token. A name can still be renamed between the preflight and the action within one call; the next call detects it.

The React Dashboard's repository explorer serves the same reads to the signed-in principal through four GET BFF routes (`apps/api/src/dashboard-repository-explorer-router.ts`). The browser never chooses the action: each route maps to one fixed `github_read` action, inputs pass the `github_read` schema before the runner sees them, the answer is an allowlisted projection (file text, entry names, and search fragments of repositories the principal can already read), and failures carry fixed copy rather than runner or GitHub text. The reads stay in the page's in-memory query cache. A read is promoted into a workspace with `workspace_open` `promoteFrom`, which re-runs the grant and identity checks before any record or clone exists and pins the checkout to the read commit. A promoted workspace receives no secrets, global secrets included, unless the request confirms injection; the explorer's **Open workspace at this commit** never does.

Repository creation (`github_repository_create`) is a separate, workspace-free
tool, because the repository does not exist yet and `workspace_open` must never
create one as a side effect of a clone failure. It creates organization-owned
repositories only, through the requesting principal's own GitHub App
installation on that organization (in `cloudflare-access` or `oidc` mode, never the
operator-configured installation; in `owner-bearer` mode, the configured
installation only after GitHub confirms it belongs to the requested
organization). Before minting anything, the runner verifies the installation
live with the App JWT: it must belong to the requested organization, be an
`Organization` account, be unsuspended, and grant `administration: write`.
Write access to an existing repository never counts. Only then does it mint an
installation token narrowed to `administration: write` with no repository
restriction, used in-process for one `POST /orgs/{org}/repos` call; it never
reaches a container, a result, an error, or the audit record. No operator or
principal fallback credential (`GH_TOKEN`, `GITHUB_TOKEN`) is ever used for
creation. Personal accounts are refused (`NOT_SUPPORTED`) because installation
tokens cannot create user-owned repositories. The harness never deletes a
repository it created. Each attempt is audited as `github.repository_create`
(principal, owner/name, visibility, repository ID, installation ID, success,
error code). The executable owner is
[`apps/runner/src/github-repository-creator.ts`](../../apps/runner/src/github-repository-creator.ts),
with evidence in
[`apps/runner/test/github-repository-creator.test.ts`](../../apps/runner/test/github-repository-creator.test.ts).

Repository listing (`github_repositories_list`, and the Dashboard's
`/dashboard/api/v1/github/repositories` routes) reads only through credentials
the principal already holds: its bound installations and, for a `connected`
GitHub user, that user's own token, used in-process for `GET /user/installations`,
`GET /user/installations/{id}/repositories`, and `GET /users/{login}/orgs`. While
a user is connected the result is limited to that user's access. Reconciling
the bound installations rewrites only that principal's grants; the MCP tool
does it on each uncached call, while the Dashboard's `GET` writes nothing (no
reconcile, no token renewal or revocation) and only its CSRF-protected
`POST .../refresh` may. A reconcile stores GitHub's answer only over the exact
binding it read (record status, generation, creation and last-write time, plus a
process-local binding lifetime counter that every bind and Disconnect advances),
so a binding disconnected or rebound meanwhile, even within one millisecond, is
never recreated or overwritten.
Cached and in-flight listings are keyed by the same revisions plus the user
authorization generation, a listing is published only if the revisions it used
still match when it ends, and a user-lane answer is dropped if the
authorization changed while it was read, so a disconnect, reconnect as another
account, or rebind never serves the previous account's repository names. No operator
fallback credential or other principal's installation is used, and no token is returned to the
caller or projected (installation tokens are minted in-process to read GitHub); the BFF validates the listing against its strict schema before it
reaches the browser. Owner-bearer listing reads the configured installation
through a read-only discovery that never writes grants; bound installations
keep reconciliation's complete-or-no-write verification, so a partial or
oversized read is never stored as removed grants. The executable owner is
[`apps/runner/src/github-repository-lister.ts`](../../apps/runner/src/github-repository-lister.ts).

All write mutations and token authorization denials emit auditable events (`github_action.<action>`) into `audit_events` recording principal, repository, target entity numbers, success status, and structured error codes without storing token secrets or unbounded request payloads. Helper execution failures are classified into structured, typed error codes (`GITHUB_RATE_LIMITED` with retryAfterMs, `GITHUB_PERMISSION_MISSING`, `INVALID_PULL_REQUEST_BASE`, `GITHUB_ACTION_FAILED`, and the review/merge codes documented in [`docs/mcp-api/github-tools.md`](../mcp-api/github-tools.md)) to provide deterministic machine-readable recovery semantics for autonomous agents.
