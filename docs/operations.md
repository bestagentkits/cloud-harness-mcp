# Operations

## Health and service state

- `/healthz` proves the API process is serving HTTP.
- `/readyz` also checks runner reachability and returns 503 when the runner is
  unavailable.

On the VPS, inspect the service and the exact production Compose topology with:

```bash
sudo systemctl status cloud-harness-mcp.service
sudo journalctl -u cloud-harness-mcp.service --since "30 minutes ago"
sudo docker compose \
  -f /opt/cloud-harness-mcp/repo/compose.yaml \
  -f /opt/cloud-harness-mcp/repo/compose.production.yaml ps
curl --fail http://127.0.0.1:3100/readyz
```

The systemd and Compose owners are
[`deploy/systemd/cloud-harness-mcp.service`](../deploy/systemd/cloud-harness-mcp.service),
[`compose.yaml`](../compose.yaml), and
[`compose.production.yaml`](../compose.production.yaml).

## Persistent and ephemeral data

The production defaults place:

- SQLite workspace, principal, dashboard, GitHub binding, artifact metadata,
  and audit state at
  `/var/lib/cloud-harness/state/cloud-harness.db`, with the session databases
  of the opt-in [durable agent engine](#durable-agent-engine) beside it in
  `agent-sessions-v2/` (and, from releases before the engine upgrade, the
  sealed lineages in `agent-sessions/`);
- active workspace clones below `/var/lib/cloud-harness/jobs`;
- retained artifact payloads below `/var/lib/cloud-harness/artifacts`;
- release-time recovery sets below `/var/lib/cloud-harness/backups`; and
- runtime configuration, GitHub App key, and secret keyring below
  `/etc/cloud-harness-mcp`.

The database persists workspace and task metadata across runner restarts.
Interactive shell, session, and Dashboard Terminal streams remain in-memory, while background tasks
and dependency graphs are durable in SQLite. Startup reconciles in-flight tasks
from prior process boots to `FAILED` with `error_code: "RUNNER_RESTARTED"` while
preserving completed task metadata and file logs.
Startup also restarts each retained workspace executor. One that will not
restart is replaced from its kept checkout; if that fails too, only that
workspace moves to `EXPIRED_RECOVERABLE` for `workspace_recover` (or closes, if
its checkout is gone), the runner logs a warning naming it, and startup
continues for the others
([troubleshooting](troubleshooting.md#containers-and-cleanup)).
Workspace clones are operational, TTL-bound data and are deleted on
close/expiry; they are not a durable source control remote or a backup.
The same state database also owns the stable random runner-instance identity
used to scope Docker reconciliation.

Metadata schema v2 adds principal-bound API-key hashes and safe lifecycle
metadata. A database backup therefore does not recover plaintext keys; clients
must keep their one-time value in a private credential store.

## Backup and restore

[`deploy/scripts/deploy-release.sh`](../deploy/scripts/deploy-release.sh)
stops the service before creating a timestamped recovery set containing the
SQLite database, artifact payload archive, and a root-owned copy of the runtime
configuration/key directory. On deployment failure it restores the prior
database and artifact payloads and reuses the unchanged configuration. It does
not back up active workspace files or prune old recovery sets.

Treat the database, artifact payloads, runtime configuration, GitHub App key,
and complete secret decrypt keyring as one coherent recovery unit. Stop the
service before copying it so no dashboard, MCP, reaper, WAL, or artifact write
can race the snapshot. List and close active workspaces first, or explicitly
accept that their TTL-bound checkouts and in-memory operations are excluded.
Use the directory shape created by the deploy script rather than inventing a
database-only backup.

To restore, keep the service stopped, preserve the current recovery unit, and
select one verified snapshot. Restore its database and matching artifact
archive together. If the configuration or keyring changed since that snapshot,
restore the matching root-owned config copy before starting the same or a
schema-compatible release. Never combine an old database with newer artifacts
or a keyring that cannot decrypt its recorded versions. Check readiness,
dashboard secret readiness, artifact retrieval, and sanitized audit continuity
before reopening writes. The state store intentionally refuses an unsupported
schema version.

If workspace content must be retained, commit changes and use `git_push` only
when the configured GitHub App has repository write access; verify the remote
result before closing. Otherwise export the required files before close. The
executor itself never receives a repository credential. Host-side archival
should be exceptional, performed only after stopping the exact verified
executor, and scoped to its opaque job directory.

## Secret key rotation

The keyring is versioned so encryption can move to a new active key without
losing decrypt access to older secret versions. Back up the coherent recovery
unit first. Add a new unique key version, make it active, retain every old key,
and restart with the complete runner-only keyring. Quiesce secret mutations,
keep the service or all write paths quiesced for the operation, then invoke the
one-off runner re-encryption entry point owned by
[`apps/runner/src/rekey-secrets.ts`](../apps/runner/src/rekey-secrets.ts) through
the `secrets:rekey` package script or its compiled runner command.

That command re-encrypts secret versions, workspace secret snapshots,
downstream MCP OAuth grants and pending flows, MCP Events webhook secrets, and
webhook automation connection secrets and outbound credentials, and GitHub user authorizations. A grant or authorization is rewritten only while
its generation is unchanged (rekey itself never changes the generation), so a concurrent token refresh is never overwritten.

The command is interruptible and safe to resume; verify that it completes,
take a new coherent backup, and keep old decrypt keys through the release and
rollback window. Remove an old key only after source, database inspection, and
a restore rehearsal prove no retained ciphertext or rollback snapshot needs
that version. Do not run re-encryption from the API or expose key material in
command output.

## Cleanup

Normal cleanup is `workspace_close` or reaper auto-close after the recoverable
grace. It stops known shell/session/task children, removes the named executor,
deletes only the verified job directory, and records the workspace as closed.
TTL expiry alone only removes the executor; the checkout stays on disk while
the workspace is `EXPIRED_RECOVERABLE`. Startup also reconciles database,
filesystem, and Docker inventories, scoped to the configured runner instance.

### Expired workspaces and auto-close

The quota, idle TTL, wall TTL (default lifetime), maximum requestable lifetime,
and recoverable grace are set in Dashboard →
Settings → **Workspace limits & lifecycle**, falling back to the runner
environment ([configuration](configuration.md#workspace-and-repository-policy)).
The panel also shows the reaper interval, your counted, recoverable, and
auto-close-retained workspaces, and the per-executor ceilings that multiply
with every concurrent workspace. TTL and grace changes apply only to
workspaces opened afterwards. Lowering the quota closes nothing; it blocks new
opens and recoveries until usage drops.

An expired workspace becomes due for auto-close at roughly expiry + grace +
one reaper interval. Before deleting it, the reaper holds a mutation lease and
checks for running agents within their TTL, uncommitted or untracked paths
in the checkout and in each linked worktree (a clean worktree does not hold the
workspace), stashes, and commits on any local branch or worktree `HEAD` that no
remote-tracking ref contains. A
successful `git_push` moves the checkout's remote-tracking ref to the pushed
commit, and the commit a workspace was cloned at counts as on the remote, so
pushed and freshly cloned work is not mistaken for unsaved work. Git-ignored
files are not checked and are deleted with the checkout. Any of these,
or a check that cannot run, defers the close: the workspace stays
`EXPIRED_RECOVERABLE`, its `error` starts with `auto-close deferred:` and names
the reason, and the reaper retries after the longer of its grace and one hour.
A clean workspace is closed and audited as `workspace.auto_closed`; a deferral
is audited as `workspace.auto_close_deferred` when its reason changes. Before
this check existed, the reaper deleted recoverable workspaces after a fixed
hour regardless of unsaved work.

A retained workspace never closes on its own while the unsaved work remains,
so it keeps using disk. To clear one, use `workspace_status` or
`workspace_recover` in `status` or `patch` mode to see what is unsaved, push
or export it (`workspace_recover` `export` mode, or resume and push), then
`workspace_close`. Calling `workspace_close` directly discards the unsaved
work. The check is owned by `autoCloseBlocker` in
[`apps/runner/src/workspace-service.ts`](../apps/runner/src/workspace-service.ts)
and the `close_check` mode in
[`worker/harness-worker.mjs`](../worker/harness-worker.mjs).

Inspect managed containers before any manual action:

```bash
sudo docker ps -a --filter label=cloud-harness.managed=true \
  --format 'table {{.ID}}\t{{.Names}}\t{{.Status}}\t{{.Label "cloud-harness.workspace"}}'
```

Call `workspace_close` when the runner still owns the record. After a damaged
or unavailable runner, reconcile the container label and opaque workspace ID
against SQLite before removing an exact container or directory. Never delete
the jobs root recursively and never apply broad Docker cleanup on a shared
host.

Monitor free space because the workspace size setting is not a hard quota:

```bash
df -h /var/lib/cloud-harness
sudo du -sh /var/lib/cloud-harness/jobs/*
```

## Managed package releases

Managed toolbox packages live below `PACKAGES_ROOT`
(`/var/lib/cloud-harness/packages` by default), mounted read-write only into
the runner; `HOST_PACKAGES_ROOT` must name the same path. Each release is an
immutable directory recorded in the state database with its tree digest, lock,
SBOM, and provenance. Plans, applies, bindings, and the binding history are
rows in the same database, owned by
[`apps/runner/src/package-store.ts`](../apps/runner/src/package-store.ts).

Retention is reference-based. A release stays while a binding points at it,
while it is among the last five entries of a binding's rollback history, or
while a retained workspace's profile references it. Workspace bindings go
away with their workspace once it is closed or failed. Uninstalling a package
(`packages_remove` or **Uninstall** on the Dashboard Packages page, audited as
`package.removed`) deletes its binding and history and frees releases nothing
else references at once; releases a retained workspace still mounts wait for
the hourly collection. That is the way to recover from the per-owner storage
quota. Collection of unreferenced releases is scoped to the recorded release
path. Expired and rejected plans are purged, and applied plans lose their lock
text, after a fixed retention owned by `package-store.ts`.

A release directory found missing at startup is marked `MISSING` rather than
rebuilt. If the packages root itself is absent (storage not mounted yet),
startup marks and removes nothing. When a `MISSING` release's directory comes
back, startup or the hourly collection restores it to `VERIFIED` if its tree
digest still matches (audited as `package.release.restored`) and removes the
directory if it does not. A filesystem failure during this startup reconcile
is logged as a runner warning (`managed package startup reconcile failed`)
and does not stop the runner; check the mount and permissions of
`PACKAGES_ROOT`.

Releases are rebuildable from their locked plans, so they are not part of the
deploy script's recovery set. If you back them up, treat the state database
and `PACKAGES_ROOT` as one unit: stop the service, copy both, and restore them
together. An old database with a newer package tree, or the reverse, leaves
bindings pointing at releases that the startup verification marks `MISSING`.
Never delete the packages root recursively; remove a release only through the
runner or after confirming in SQLite that nothing references it.

Monitor its size alongside the other state roots:

```bash
sudo du -sh /var/lib/cloud-harness/packages
```

### Package registry egress

The provisioning proxy's built-in allow-list has no npm or PyPI host, and
`scripts/verify-compose-boundaries.mjs` asserts that. To let package builds
reach a registry, the owner adds hostnames to the non-secret, proxy-only file
`/etc/cloud-harness-mcp/provisioning-proxy.env`. Compose loads it only into the
`provisioning-proxy` service and treats a missing file as empty, which needs
Docker Compose 2.24 or newer. Never point it at `runtime.env` and never put
credentials in it.

```bash
# /etc/cloud-harness-mcp/provisioning-proxy.env
PACKAGES_PROXY_HOSTS=registry.npmjs.org,pypi.org,files.pythonhosted.org
```

Use `registry.npmjs.org` for npm, and `pypi.org` plus `files.pythonhosted.org`
for uv. A uv build also downloads its managed Python from GitHub releases, so
it needs `github.com` and `release-assets.githubusercontent.com` as well. The
proxy's Compose-set `ALLOWED_HOSTS` (the Git and toolkit hosts, which normally
include `github.com`) apply to package builders too, and these registry hosts
apply to toolkit helpers too, because both share the one proxy. The value is a comma-separated list of lowercase DNS hostnames; IP
literals, wildcards, ports, and other non-hostnames are logged on the proxy's
stderr and ignored, and the proxy still starts. Apply a change by restarting
the service, which recreates the stack through the installed Compose wrapper
with the production file set, then check the proxy for ignored entries:

```bash
sudo systemctl restart cloud-harness-mcp.service
sudo docker logs --tail 200 cloud-harness-mcp-provisioning-proxy-1 2>&1 | grep PACKAGES_PROXY_HOSTS
```

Remove the line, or the file, and restart again to withdraw registry access. Builds that need a blocked host fail with `UNAVAILABLE` and name the
host to add.

## Dashboard terminals

Dashboard Terminal PTYs are runner memory, not state. A runner restart or
redeploy ends every open terminal; operators see them as lost and open a new
session, and there is nothing to back up or restore. The executor restart that
follows reconciliation ends any process those shells left behind. Closing a
terminal from `/dashboard/terminals` or the workspace tab ends its whole shell
session without touching the workspace.

Terminals need the runner to reach Docker over a unix socket, which the
production Compose topology provides. The per-workspace limit, idle timeout,
lifetime, and retained output are runner settings documented in
[configuration](configuration.md#dashboard-terminal). Their lifecycle appears
in the audit log only as `terminal.opened` and `terminal.closed`; input and
output are never retained there, so the audit log cannot reconstruct a session.

## Managed API-key lifecycle

Create, list, and revoke keys through the Access-authenticated dashboard. A key
cannot be recovered after its creation response. For planned replacement,
create a new key, update and canary the client against
`https://api.harness.zuey.me/mcp`, then revoke the old key and verify the next
request is rejected. For suspected disclosure, revoke first and inspect only
redacted audit/log metadata. Do not copy a key into shell history, URLs,
tickets, or shared logs.

### API-key schema rollback

Downgrading from metadata schema v2 to a binary that supports only v1 destroys
all managed API-key records by design. Quiesce dashboard and MCP writes, stop
the service, and take a coherent recovery backup before running the runner's
compiled migration command from the exact release checkout:

```bash
npm run metadata:down:v1 -w @cloud-harness/runner -- /path/to/db
```

Keep the database offline for the command. It requires version 2, drops only
the API-key table, and resets the metadata version to 1. Then deploy the prior
binary, keep `API_KEY_AUTH_ENABLED=false`, and canary readiness, OAuth,
dashboard, unrelated metadata, and the absence of the hidden route. Restore
the backup instead of retrying manually if the downgrade does not complete.

## MCP gateway schema rollback

A pre-v6 runner cannot start on a v6 ledger. Downgrading from metadata schema v6
to a pre-v6 runner destroys the MCP gateway registry by design. Quiesce dashboard
and MCP writes, stop the service, and take a coherent recovery backup before
running the runner's bounded downgrade from the exact release checkout:

```bash
npm run metadata:down:v5 -w @cloud-harness/runner -- /path/to/db
```

Keep the database offline for the command. It requires version 6, drops only the
four `mcp_gateway_*` tables (servers, cached tools, tool permissions, and
traces), and resets the metadata version to 5. Unlike `metadata:down:v1`, it does
not chain further down, so `api_keys`, `global_secret_references`,
`global_secret_versions`, `secret_references.description`, and the
`secret_references.purpose` and `global_secret_references.purpose` columns are
preserved.
Then deploy the prior runner and canary readiness, the dashboard, unrelated
metadata, and the absence of the `/mcp-gateway` route. Restore-from-backup
remains the fallback instead of retrying a downgrade that does not complete.

## Downstream MCP OAuth schema rollback

Metadata schema v7 adds the encrypted downstream OAuth grant and pending-flow
tables and the per-server OAuth configuration column. A v6 runner cannot start
on a v7 ledger. Downgrading to a v6 runner destroys every downstream OAuth
grant and every server's OAuth configuration by design; affected servers must
be reconfigured and reconnected after a later upgrade. Quiesce dashboard and
MCP writes, stop the service, and take a coherent recovery backup before
running the bounded downgrade from the exact release checkout:

```bash
npm run metadata:down:v6 -w @cloud-harness/runner -- /path/to/db
```

Keep the database offline for the command. It requires version 7 (a v8 ledger
first needs `metadata:down:v7`, below) and changes
only the downstream OAuth schema, leaving the MCP gateway registry, API keys,
and secret tables in place; it never chains further down. To reach v5, run
`metadata:down:v5` afterwards as described above. The exact statements are
owned by `downgradeMetadataSchemaToV6` in
[`apps/runner/src/metadata-schema.ts`](../apps/runner/src/metadata-schema.ts)
and the command by
[`apps/runner/src/metadata-schema-down-v6.ts`](../apps/runner/src/metadata-schema-down-v6.ts).
Then deploy the prior runner and canary readiness, the dashboard, and the MCP
server list. Restore-from-backup remains the fallback.

## GitHub user authorization schema rollback

Metadata schema v8 adds `github_user_authorizations`: one row per principal with
the encrypted GitHub user token pair and the non-secret `connected`, `revoked`
or `disconnected` status. A v7 runner cannot start on a v8 ledger. Downgrading
discards every stored authorization, tokens and status alike, by design: members
must reconnect (Dashboard → Integrations → GitHub → GitHub user) after a later
upgrade, and a principal that had connected falls back to the legacy secret
lane in the meantime, because there is no row left to say otherwise. Quiesce
dashboard and MCP writes, stop the service, and take a coherent recovery backup
before running the bounded downgrade from the exact release checkout:

```bash
npm run metadata:down:v7 -w @cloud-harness/runner -- /path/to/db
```

Keep the database offline for the command. It requires version 8, drops only
`github_user_authorizations`, and never chains further down, so downstream OAuth
grants, the MCP gateway registry, API keys, and the secret tables stay in place.
To go below v7, run `metadata:down:v6` and then `metadata:down:v5` in that
order: each requires exactly the version above its target, so `metadata:down:v6`
refuses to run on a v8 ledger and changes nothing. The exact statements are
owned by `downgradeMetadataSchemaToV7` in
[`apps/runner/src/metadata-schema.ts`](../apps/runner/src/metadata-schema.ts)
and the command by
[`apps/runner/src/metadata-schema-down-v7.ts`](../apps/runner/src/metadata-schema-down-v7.ts).
Then deploy the prior runner and canary readiness and the dashboard.
Restore-from-backup remains the fallback.

## MCP Events state schema rollback

MCP Events add runner state schema v13 (event subscriptions, callback
verifications, the event outbox, and delivery rows). A pre-v13 runner refuses a
v13 state database, so release rollback relies on the pre-deploy recovery set,
which restores the prior database together with the release. There is no
packaged command for this downgrade. The bounded `downgradeStateSchemaToV12` in
[`apps/runner/src/principal-store.ts`](../apps/runner/src/principal-store.ts)
drops only the four event tables, and refuses while any subscription or outbox
row exists unless data loss is explicitly allowed. A lossy downgrade discards
every subscription and undelivered event; clients must subscribe again after a
later upgrade, and nothing replays the lost events.

## Webhook automation state

Automation connections, rules, deliveries, workflows, and transitions live in
additive, unversioned tables in the runner state database
([`apps/runner/src/automation-schema.ts`](../apps/runner/src/automation-schema.ts)).
The normal state backup covers them. Raw webhook payloads are never stored;
a delivery keeps only bounded normalized fields, which is what replay re-matches.

Adding the Linear, Jira, and custom providers rebuilt `automation_connections`
in place to widen its provider check and added nullable columns. A code-only
rollback to a GitHub-only release still reads and writes GitHub rows unchanged,
but that release's response schemas accept only GitHub connections, rule
matches, deliveries, and workflows, so any other provider's row makes its
connection, rule, delivery, or run lists fail. Before such a rollback, delete
every non-GitHub connection on the Dashboard (and remove the matching provider
webhooks). Deleting a connection removes its rules, deliveries, runs, and their
transitions with it, and is refused with `CONFLICT` while any of its runs is
queued, running, still publishing, or still closing its workspace: cancel those
runs from their run pages and wait for cleanup first. A run whose
`workspace_close` keeps failing stops retrying 25 hours after it ended (the
longest configurable wall TTL plus an hour), when the workspace is past its hard
deadline and the runner reaper owns it; the runner logs
`automation_cleanup_released` with the last error code, and the run then no
longer blocks deletion
([`apps/runner/src/automation-service.ts`](../apps/runner/src/automation-service.ts)). A GitHub rule whose match
was saved with an explicit `"provider": "github"` also fails the older strict
match schema; save it again without that field before rolling back.

To stop new runs, disable the connection (its deliveries then return `401`) or
the rule (its queued workflows are cancelled) on the Dashboard. A workflow that
already holds a workspace keeps running until it ends or is cancelled from its
run page, which also cancels the agent and closes the workspace. Cancel running
workflows before unsetting `AUTOMATIONS_ENABLED`: with the flag off the runner's
engine does not tick, so an in-flight workflow is left until the flag returns
and its workspace is reclaimed only by normal expiry. After a suspected secret leak, use **Rotate secret** on
the connection and update the provider's webhook at once (for Linear, set the
new secret with its API's `webhookUpdate`, which also works for a webhook
created on Linear's settings page; or have Linear generate one with
`webhookRotateSecret` and supply it in the rotation as `signingSecret`):
rotation has no grace window, so deliveries signed
with the old secret return `401` until the provider has the new one. A leaked
Linear API key or Jira API token is revoked at the provider; replace it with
**Outbound credentials** on the connection card, or remove it with **Clear
credentials**.

Coding workflows add the `coding_actions` receipt table and coding columns on
the workflow row, also additive. To stop coding at once, set
`AGENT_CODING_ENABLED=false` and restart the runner: each running coding
workflow fails with `CODING_DISABLED` at its next step, before anything more
is published, and is cleaned up like any other workflow
([configuration](configuration.md#coding-automations)). A workflow that failed
with `EFFECT_UNKNOWN` stopped because GitHub could not confirm whether its push
or pull request happened. Check the repository for its `agent/` branch and
pull request before labelling the issue again; the harness never retries that
step on its own.

Owner approvals of held coding steps (`AGENT_APPROVALS_ENABLED`) add the
`agent_action_approvals` table and approval columns on the workflow row, and
the first start rebuilds the workflow table once to admit the
`WAITING_FOR_HUMAN` state, keeping every row and index. Before a code-only
rollback to a release without approvals, set `AGENT_APPROVALS_ENABLED=false`
and let one engine pass fail the waiting runs with `APPROVALS_DISABLED`: an
older runner does not know the waiting state and would leave such a run and
its workspace until the workspace expires. Pending approvals are listed on the
Dashboard **Approvals** page; there is no MCP tool to decide them.

Agent tool-call approvals and parking
([ADR 0013](adr/0013-agent-approval-park-and-resume.md)) rebuild
`agent_action_approvals` once on the first start to add the agent subject
columns and allow rows without a workflow, keeping every row and index, and
add the `agent_parks` and `owner_activation_requests` tables. All changes are
additive. Before a code-only rollback to a release without them, set
`AGENT_APPROVAL_PARK_ENABLED=false` and decide or let expire every pending
agent approval on the **Approvals** page, so no agent is left parked: an older
runner does not read the park records and reports a parked agent only as
`CANCELLED`. Its workspace then expires on its own lease.

Review bundles ([ADR 0014](adr/0014-review-bundles-defer-to-finalize.md))
add the `agent_deferred_entries` table on the first start; the change is
additive. Before a code-only rollback to a release without them, set
`AGENT_APPROVAL_DEFER_ENABLED=false` and decide every pending `Review bundle`
on the **Approvals** page and let the runner apply or discard them: an older
runner neither applies nor discards staged entries, so an approved bundle it
finds is never written.

## Model catalog state schema rollback

The model catalog adds runner state schema v14: one table of last-good catalog
snapshots. A pre-v14 runner refuses a v14 state database, so release rollback
relies on the pre-deploy recovery set as for v13. The snapshots are a cache the
runner rebuilds from providers, so the bounded `downgradeStateSchemaToV13` in
[`apps/runner/src/principal-store.ts`](../apps/runner/src/principal-store.ts)
drops the table without a data-loss guard; the next search refetches.

## Agent session state schema rollback

Persisted agent sessions add runner state schema v15, effect receipts v16, and
the agent engine v17. An older runner refuses a newer state database, so
release rollback relies on the pre-deploy recovery set as for v13. The bounded
schema downgrade from v17 to v14, what each step refuses without explicit data
loss, and how to clear the way first are described once, under
[kill switch and rollback](#kill-switch-and-rollback). A lossy downgrade
discards every persisted conversation and receipt: the affected agents can no
longer be continued with `continueFrom`, while their records, logs, and usage
stay intact.

State schema v19 widens the agent engine constraint for the managed CLI
engines (`codex`, `claude-code`). An older runner refuses a v19 database, so
release rollback again relies on the pre-deploy recovery set. With the runner
stopped, `downgradeStateSchemaToV18` in `apps/runner/src/principal-store.ts`
rebuilds the agents table with the v18 constraint. It refuses while any agent
of a managed CLI engine exists. With explicit data loss (`allowDataLoss`) it
rewrites those agents' engine to `pi-coding`, so their records, logs and usage
stay but no longer say which CLI ran them; none of them was continuable. Every
deeper downgrade runs this check first. Turn `AGENT_CODEX_RUNTIME_ENABLED` and
`AGENT_CLAUDE_CODE_RUNTIME_ENABLED` off before rolling back.

State schema v20 rebuilds `agent_messages` for lifecycle-command receipts: the
engine-reported `ACKNOWLEDGED` and `APPLIED` states, owner cancel receipts and
the runner's request id. An older runner refuses a v20 database, so release
rollback relies on the pre-deploy recovery set. With the runner stopped,
`downgradeStateSchemaToV19` in `apps/runner/src/principal-store.ts` maps
`ACKNOWLEDGED` and `APPLIED` back to `SENT`, drops the cancel receipts (no
caller replays them) and rebuilds the table with the v19 constraints; every
deeper downgrade steps through it first. It needs no `allowDataLoss`: no caller
replays a cancel receipt, and a mapped receipt still answers its key. The agent
image must roll back with the runner, because an older runner does not know the
`command_receipt` record a newer agent image sends and treats it as a protocol
violation that interrupts the run at its first message or cancel. The release
rollback already restores both: `deploy/scripts/release-runtime.sh` records the
agent image next to the runner image for each release.

State schema v21 adds a nullable `session_id` column to `agents` and to
`agent_tombstones` for the canonical session ID
([ADR 0017](adr/0017-agent-control-plane-sessions.md)). The migration backfills
the agents column from the recorded continuation roots. An agent of a workspace
that is no longer active and has no session row left gets `null`. An older
runner refuses a v21 database, so release rollback relies on the pre-deploy
recovery set. With the runner stopped, `downgradeStateSchemaToV20` in
`apps/runner/src/principal-store.ts` only sets the version back. It keeps both
columns, which a v20 runner never reads or names, so no session ID is lost. That
matters because a closed workspace's continuations and compacted agents can no
longer have theirs derived. Every deeper downgrade steps through it first. The
re-upgrade keeps every stored ID and backfills only the agents a v20 runner
added. Tombstones a v20 runner writes in the meantime get none. The agent image
needs no rollback for this version.
rollback for this version.

The `agent_run_records` table, which holds each managed CLI run's version,
adapter revision, credential mode and connection id, is additive: an older
runner ignores it, and nothing needs to be rolled back.

### Native login credential homes

With a native login flag on, `AGENT_NATIVE_LOGIN_HOME_ROOT` (default
`/var/lib/cloud-harness/runtime-homes`) holds provider logins, one directory
per connection and runtime.

- Treat it like the secret keyring: exclude it from shared backups, and never
  copy it into a support bundle.
- Revoking or deleting a connection removes that connection's home. To retire
  the mode, turn both `AGENT_*_NATIVE_LOGIN_ENABLED` flags off, restart the
  runner, then remove the directory's contents.
- The runner also creates the `AGENT_NATIVE_LOGIN_EGRESS_NETWORK` bridge, and
  one `<agent container>-egress` proxy container per running native-login
  agent. Agent cleanup and startup reconciliation remove the proxies by label.
  The bridge stays and can be removed with `docker network rm` once no
  native-login agent runs.

### Runtime account grants rollback

Member grants on organization connections live in the
`runtime_account_grants` table of the runner state database, and account
pools live in `runtime_account_pools`. The runner
creates the table with the connection table, which in this release happens
only when a native login flag is on. Organization connections are rows in
`runtime_account_connections` with `organization` ownership. Back up the state
database before upgrading, as in [Backup and restore](#backup-and-restore).

On a rollback to a release before grants, nothing has to be migrated back.
That release never reads `runtime_account_grants`, and it skips organization
connection rows without rewriting or deleting them. It never reads the pool
table either. Turning `AGENT_RUNTIME_ACCOUNT_GRANTS_ENABLED` off is the
lighter rollback: existing grants stay stored but are not honoured. Personal connections and
legacy single-credential model profiles keep working. Upgrading again restores
the organization connections and their grants as they were. Do not drop the
table or delete the rows by hand while a rollback is possible.

### Runtime account admission migration and rollback

With `AGENT_RUNTIME_ACCOUNT_ADMISSION_ENABLED` on, the runner creates the
`agent_account_admissions` table in its state database at start
(`initializeAccountAdmissionSchema` in
`apps/runner/src/runtime-account-admission.ts`). It is a side table: one row
per admitted agent generation with the connection, its owner, the grant
revision, the pool and generation, the quota observation time and the run's
project. It holds no secret. No existing table or column changes, and with the
flag off the table is neither created nor written. A workspace purge removes
its rows together with the workspace's agent rows. Back up the state database
before enabling it, as in [Backup and restore](#backup-and-restore).

To roll back, turn the flag off and restart the runner. Spawns go back to the
native-login-only path and no new row is written. The pinned rows stay
readable. A run admitted while the flag was on is still re-checked at launch
and is still ended when its account is revoked, so it does not have to be
drained first. A release before admission does not end them on revocation,
so before rolling back to one, cancel the runs listed in the table that are
still unfinished. A release before admission never
reads the table either, and its agent rows and run records are unchanged, so
nothing has to be migrated back. Do not drop the table by hand while a
rollback is possible: re-enabling the flag resumes per-project revocation for
the runs it lists.

### Runtime account health migration and rollback

With `AGENT_RUNTIME_ACCOUNT_ADMISSION_ENABLED` on, the runner also creates two
side tables at start (`initializeAccountHealthSchema` in
`apps/runner/src/runtime-account-health.ts`): `runtime_account_quota`, the
latest quota observation per connection, scope, model and window, and
`runtime_account_health`, the cooldown of each connection and the circuit of
each principal and provider. Both hold timestamps and counts only, no secret
and no provider text. Both have fixed row caps, and quota also has a cap per
connection. Only rows that no longer decide anything are evicted; when only
live cooldowns, open circuits or exhausted windows remain, a new signal is
dropped instead. Revoking or deleting a connection removes its rows. No existing table or column changes,
and with the flag off neither table is created or written. Back up the state
database before enabling it, as in [Backup and restore](#backup-and-restore).

To roll back, turn the flag off and restart the runner, or install a release
before these tables. Neither reads them, so nothing has to be migrated back.
Health is advisory state: dropping both tables only forgets cooldowns, open
circuits and quota evidence, which later turns rebuild, but keep them while a
rollback is possible so the state stays as it was.

The provider circuit is fed by the Model Gateway's `upstream_faults` control
operation, which keeps its fault log in memory only. A gateway restart forgets
unread faults, and no migration is involved. A runner paired with an older
gateway gets a refusal for that operation, drops it, and the circuit simply
stays closed. `MODEL_GATEWAY_PRECOMMIT_FAILOVER_ENABLED` is read at gateway
start; to roll it back, set it to `false` and recreate the gateway container.

## Managed CLI upgrade, canary and rollback

The Codex and Claude Code CLIs are pinned twice: the exact version in
`docker/managed-cli-runtimes/package.json` and its lockfile, and the accepted
range in `apps/runner/managed-cli-runtimes.json`. A new upstream release is
never promoted automatically ([ADR 0015](adr/0015-managed-coding-cli-runtimes.md),
decision 9).

**Tracking.** `.github/workflows/managed-cli-updates.yml` runs daily and on
demand. It reads the pins on `dev`, asks the npm registry for each package's
`latest` stable release through `scripts/check-managed-cli-updates.mjs`, and
opens or updates one issue titled "Managed CLI update available". It holds only
`contents: read` and `issues: write`, and it never pushes, opens a pull request
or merges. A scheduled workflow runs from the default branch, so the schedule
starts once the workflow reaches `main`. The script reports one of two kinds:

- a pin bump, when the release is inside the manifest range;
- a range change, when it is not. The proposal moves the range to exactly the
  new release's minor line (`>=new <next-minor`), so no untested version in
  between is admitted. The manifest holds one range per runtime, so the old
  version is no longer accepted once the change deploys.

**Candidate.** On a branch from `dev`, run
`node scripts/check-managed-cli-updates.mjs --apply`, then
`npm install --package-lock-only --ignore-scripts --prefix docker/managed-cli-runtimes`,
and open a pull request into `dev`. Leave `verification` as it is: only the
owner's credentialed smoke test may mark a version `smoke-tested`. The pull
request's CI builds the agent image with `INCLUDE_MANAGED_CLI_RUNTIMES=true`.
That build installs the lockfile, runs `npm audit signatures` and runs
`docker/verify-managed-cli-runtimes.mjs`, which refuses a reported version
outside the range and, for each CLI, dry-runs the driver's exact arguments
against a loopback stub to prove the tool lockdown still holds. The adapter
conformance and version-gate suites
(`apps/runner/test/agent-runtime-adapter-conformance.test.ts`,
`apps/runner/test/managed-cli-version-gate.test.ts`) run in the same CI. A
failure there means the adapter needs work first; do not change the range to
get past it.

**Canary.** Before merging, build that branch's agent image on a non-production
instance with `AGENT_INCLUDE_MANAGED_CLI_RUNTIMES=true` and the runtime flag on.
In a disposable workspace, run one small agent per changed runtime, cancel one
mid-run. No API or Dashboard view shows the accepted CLI version yet; it is in
`record_json` (`cliVersion`) of the run's row in the runner state database's
`agent_run_records` table, so read it there with the runner stopped or from a
copy of the database. A native
login canary also needs the provider hosts in
[security model](security-model.md) checked against the new release source,
because the allowlist is exact. A production canary is an owner decision and
follows the
[real-provider canary runbook](#owner-authorized-real-provider-canary-runbook-subagents).
Merge only after the canary passes; promotion to production then follows the
normal `dev` to `main` release.

**Rollback.** Turning `AGENT_CODEX_RUNTIME_ENABLED` or
`AGENT_CLAUDE_CODE_RUNTIME_ENABLED` off and restarting the runner stops new
runs of that CLI at once. To return to the previous CLI, revert the bump
commit, which restores the lockfile pin and the manifest range together, and
deploy it; the deploy rebuilds the agent image from the restored lockfile. The
runner and agent images must move together: the runner probes the CLI version
against its own manifest before each admission, so pointing `AGENT_IMAGE` at an
older agent image alone is refused after a range change. A failed deploy
restores the previous release's commit and images on its own (see
[release rollback](#release-rollback)). The per-run records keep the version
each run used, so nothing in state needs rolling back.

## Revision pricing columns rollback

Revision cache prices, long-prompt tiers, and price provenance are columns added in place
to `agent_model_profile_revisions` by `initializeModelProfilePricingColumns` in
[`apps/runner/src/model-profile-state-repository.ts`](../apps/runner/src/model-profile-state-repository.ts),
without a state schema version bump. Every column is nullable or defaulted, so existing
revisions read as user overrides of unknown confidence, and a rolled-back runner keeps
reading and writing revisions by column name; its new revisions take the defaults. No data
change is needed to roll back, and the columns stay in place for the next upgrade.

Charging the new prices needs a model gateway that reads cache prices and tiers from the
control snapshot, in releases after 0.66.0-beta.17; every release with these columns
includes it. An older gateway ignores them, and Compose rolls the runner and the gateway
back together. While running the older release:

- Cache usage is billed at the input price, which over-charges models with cheaper cached
  reads.
- Long prompts on a revision with tiers are billed at the base prices, which under-charges.
  Lower the per-run cost caps of tiered profiles or avoid long prompts on them.
- An edit saved by the older runner writes a revision with only input and output prices:
  its cache prices and tiers are dropped, and its provenance reads as a user override of
  unknown confidence. Upgrading again does not restore them; re-enter the cache prices and
  tiers of every profile edited during the rollback.

## Model spend ledger rollback and version mixing

Aggregate spend policies are enforced against `model_spend_ledger` and
`model_spend_policies`, which `initializeModelSpendSchema` in
[`apps/runner/src/model-spend-ledger.ts`](../apps/runner/src/model-spend-ledger.ts)
creates in place without a state schema version bump and without foreign keys. A
rolled-back runner ignores both tables, so it enforces no aggregate policy, and no data
change is needed. Open rows it leaves behind are settled conservatively by the sweep after
the next upgrade. To lift enforcement during an incident without a rollback, delete the
policy instead: read its id and `generation` from `GET /dashboard/api/v1/model-spend`,
then send `DELETE /dashboard/api/v1/model-spend/policies/<id>` with
`{ "expectedGeneration": <generation> }`. The DELETE is a dashboard mutation, so it also
needs the dashboard session cookie, an `x-csrf-token` header set to the `csrfToken` field
of the `GET /dashboard/api/v1/session` response, `Content-Type: application/json`, and an
`Origin` header naming an origin in `API_ALLOWED_ORIGINS` that matches the request host;
without them it is refused with `403 origin_required`, `403 forbidden_origin`, or `415`
(see [troubleshooting](troubleshooting.md)). No MCP tool manages policies.

The ledger settles each run from the settlement the model gateway returns on revoke. A
gateway older than the runner returns no settlement and no boot id, so every run that
reached lease issue is recorded as `unreconciled` at its full `maxCostMicros` cap. That
over-counts aggregate spend but never under-counts it, and per-run caps are unaffected.
Compose rolls the runner and the gateway together, so this only lasts while the two are
mixed; expect tight policies to refuse spawns earlier than real spend would suggest until
both run the same release. A spawn that the gateway explicitly refuses at issue (for
example an unknown profile) releases its reservation at zero on any gateway version,
while an ambiguous issue failure (exec failure, timeout, unreadable answer) is charged its
cap as `unreconciled`, because the lease may exist.

## Agent session persistence and the durable engine

Both are off by default, and `pi-coding` stays the default engine; the reasons
and measurements are in [ADR 0010](adr/0010-agent-session-persistence.md). The
flags are described in [configuration](configuration.md#managed-agents).

### Canary

Enable a flag on one instance before any other, in this order:

1. Back up the runner state as for any upgrade; the flags write new rows and,
   for the durable engine, files under `agent-sessions-v2/`.
2. Set `AGENT_SESSION_PERSISTENCE_ENABLED=true` (and, only when durable agents
   are wanted, follow the durable steps below), then restart the runner.
3. In a disposable `network-none` workspace, run a small agent on a cheap
   profile, let it finish, and continue it with `continueFrom`. Check that
   `agent_status` reports `session.continuable: true` for the first agent and
   that the follow-up answers from the earlier context. For the durable engine,
   repeat with `runtime: "pi-durable"`.
4. Cancel a running agent and confirm that it ends `CANCELLED` (or
   `INTERRUPTED` after a runner restart), never `SUCCEEDED`.
5. Close the workspace and confirm that its sessions and, for durable agents,
   its `agent-sessions-v2/<lineage>.sqlite` files are gone.

The live benchmark run recorded in the ADR exercised steps 2 to 4 on a local
Compose stack. A production canary is an owner decision and follows the
[real-provider canary runbook](#owner-authorized-real-provider-canary-runbook-subagents).

### Kill switch and rollback

Unsetting either flag and restarting the runner is the kill switch. The runner
reads both flags only at start, so the change takes effect only through that
restart, and the restart treats running agents like any other: a clean stop
cancels every running agent, and an agent left behind by an abrupt stop is
marked `INTERRUPTED` when the runner comes back. Nothing resumes on its own.
After the restart, `continueFrom` (with persistence off) and durable spawns and
continuations (with the durable engine off) are refused with `NOT_SUPPORTED`.
The default spawn path never reads the stored sessions, so turning the flags
off needs no data change. Stored sessions, receipts, and durable lineage
databases stay until the retention in `AGENT_SESSION_RETENTION_MS` purges them
or their workspace closes, so turning a flag back on makes those agents
continuable again. Until then, leftover durable lineage databases keep counting
toward the `AGENT_*_SESSION_BYTES` budgets even with the durable engine off, for
their workspace, its owner, and the instance. With persistence still on, a
later `pi-coding` `continueFrom` can therefore be refused with `LIMIT_EXCEEDED`.
`AGENT_DURABLE_MAX_LINEAGE_BYTES` caps only durable commits, so raising it does
not change that refusal. Reclaim the space by closing the workspace (which also
deletes its other stored sessions), waiting for `AGENT_SESSION_RETENTION_MS` to
purge the stores, or raising the session budgets within their bounds
([configuration](configuration.md#managed-agents)) and restarting the runner.

A rollback to a runner older than session persistence also needs the schema
steps in
[`apps/runner/src/principal-store.ts`](../apps/runner/src/principal-store.ts):
`downgradeStateSchemaToV14` steps v17 to v14 through `downgradeStateSchemaToV16`
and `downgradeStateSchemaToV15`. Each step refuses while the data it drops
exists unless data loss is allowed: durable agents for v16, stored receipt text
for v15, and persisted sessions for v14. Only agents spawned with persistence
or on the durable engine store receipt text; every other effect keeps hashes
only and never blocks the v15 step. Retention alone does not clear the way:
it clears receipt text, but a purged session keeps its row (`PURGED`), which
still blocks v14, and a durable agent's record still blocks v16. To step down
without data loss, turn the flags off, close the affected workspaces (which
deletes their sessions, receipts, and lineage databases), and wait until their
agent records are compacted after `AGENT_RETENTION_SECONDS`. Otherwise the
downgrade needs data loss allowed. Delete `agent-sessions/` and
`agent-sessions-v2/` after a downgrade below v17.

### Durable agent engine

The durable agent engine is off by default and absent from the default agent
image. To offer it:

1. Rebuild the agent image with the engine, for example
   `docker compose --profile images build --build-arg INCLUDE_DURABLE_RUNTIME=true agent-image`.
   Compose also reads `AGENT_INCLUDE_DURABLE_RUNTIME=true` from its variable
   interpolation environment, which is how a release rebuild keeps the engine;
   check it with `docker compose config` before relying on it. A rebuild
   without it produces the default image again.
2. Set `AGENT_DURABLE_RUNTIME_ENABLED=true` for the runner and restart it. Keep
   `AGENT_DURABLE_MAX_LINEAGE_BYTES` within the free space of the state volume.
   Lineage databases also count toward the `AGENT_*_SESSION_BYTES` budgets, so
   raise `AGENT_WORKSPACE_SESSION_BYTES` (and the owner and instance budgets
   above it) when durable runs need more than the 64 MiB workspace default.

With the flag on but the default image, each durable run fails at start with an
error that names the build argument. Lineage databases live in
`agent-sessions-v2/` beside the state database, are part of runner state, and
follow its backup; closing a workspace deletes them. Turning the engine off
follows the [kill switch](#kill-switch-and-rollback).

State schema v17 records each agent's engine and whether its run left
unfinished work. A rollback to a v16 runner needs
`downgradeStateSchemaToV16` from
[`apps/runner/src/principal-store.ts`](../apps/runner/src/principal-store.ts),
which refuses while durable agents exist unless data loss is allowed; the
older runner would treat them as coding agents. Delete `agent-sessions/` and
`agent-sessions-v2/` after such a downgrade.

### Durable engine upgrade (Pi Durable 1.3.0 to 1.7) and rollback

Releases up to the engine upgrade ran Pi Durable 1.3.0 and kept each lineage
database in `agent-sessions/`. The upgraded runner runs Pi Durable 1.7 and keeps
new lineages in `agent-sessions-v2/`, whose `store-version.json` marker names
store version 2. Pi Durable 1.7 migrates a SQLite database it opens to a schema
that 1.3.0 refuses to open, so the runner never opens a 1.3.0 database. The
store, its marker check, and the refusals are owned by
[`apps/runner/src/durable-session-store.ts`](../apps/runner/src/durable-session-store.ts).

- **1.3.0 lineages are sealed, not migrated.** The runner measures them toward
  the session byte budgets and deletes them when their workspace closes or
  retention purges them, but it never opens, copies, or writes them. Their
  agents report `session.continuable: false` and `run.resumable: false`, and a
  `continueFrom` of one is refused with `NOT_SUPPORTED`. The runner does not
  write this to the state database, so a rolled-back runner sees the rows as
  they were.
- **Unknown stores fail closed.** With the durable engine on, the runner refuses
  to start when `agent-sessions-v2/` carries a marker of another format or
  version, and refuses to open databases there that have no marker. The error
  names the directory. With the engine off it only measures the files, as for
  any store.

Copying each 1.3.0 lineage into the new store was not chosen. It could only be
verified against the schema, not against continuing a real 1.3.0 session on
1.7, and a lineage is a single agent's session, so starting a new agent is a
cheap replacement.

**Before deploying (owner).** Check production for live durable lineages and
drain or seal them first. The engine is off by default, so this matters only
where `AGENT_DURABLE_RUNTIME_ENABLED=true`.

1. List durable agents that are not terminal, or whose sessions are still
   continuable, from the state database. For example:
   `SELECT id, status FROM agents WHERE runtime='pi-durable' AND status NOT IN ('SUCCEEDED','FAILED','CANCELLED','TIMED_OUT','LIMIT_EXCEEDED','INTERRUPTED');`
   lists the unfinished ones, and
   `SELECT a.id, a.status FROM agents a JOIN agent_sessions s ON s.agent_id = a.id WHERE a.runtime='pi-durable' AND s.state='SEALED' AND s.continuable=1 AND NOT EXISTS (SELECT 1 FROM agent_sessions c WHERE c.continued_from = a.id);`
   lists the finished ones that can still be continued (a sealed session with
   no successor yet). These are the lineages the upgrade seals. Also check `ls /var/lib/cloud-harness/state/agent-sessions/` for lineage
   databases.
2. Let running durable agents finish, or cancel them with `agent_cancel`. A
   lineage whose work must go on is continued before the deploy. After the
   deploy it can no longer be continued; start a new agent for that work.
3. Back up the state database and `agent-sessions/` as for any upgrade.

**Rollback.** Redeploy the previous release. Its runner reads `agent-sessions/`
only, so every 1.3.0 lineage that was not deleted (by its workspace closing or
by retention) is continuable again, byte for byte as before. Lineages created
on 1.7 stay in `agent-sessions-v2/` and are invisible to the older runner: it
neither counts them toward the session budgets nor deletes them with their
workspace, and a `continueFrom` of such an agent starts an empty session rather
than resuming it. Drain durable agents before rolling back for the same reason.
After a roll-forward, remove `agent-sessions-v2/` lineages of workspaces closed
while rolled back by hand, or leave them to the next workspace close or purge
that names them.

State schema v18 adds the `note` and `runbook` kinds, the `repository` scope
and the link from a knowledge copy to its legacy memory note
([knowledge kinds](mcp-api/workspaces.md#knowledge-kinds-repository-scope-and-the-memories_-aliases)).
The upgrade links the memory copies schema v10 made to their notes and retires
those whose note is deleted or expired; it moves none of them and never deletes
a memory. At startup the runner then copies every note without a current copy
into knowledge, redacted, in bounded batches. A rollback to a v17
runner needs `downgradeStateSchemaToV17` (also reached from
`downgradeStateSchemaToV16`), which refuses while note, runbook or repository
items not copied from a memory exist unless data loss is allowed. Copies of
memories return to the synthetic project schema v10 used. If the Dashboard
Knowledge page's memory copy panel still reports notes to copy after a restart,
it lists each one it cannot copy by id and reason.

## MCP Events deployment verification

Automated tests prove [MCP Events](mcp-api/approvals-events-and-automations.md#mcp-events-webhook-delivery)
against a mock callback receiver only. A live ChatGPT subscription is
separate, owner-authorized evidence; do not claim it from the mock tests or
from configuration. After a release that ships or changes events:

1. Deploy through the normal release path and confirm readiness.
2. Confirm `server/discover` on the remote `/mcp` endpoint advertises
   `capabilities.events` and that `events/list` returns every
   `cloudharness.*` event in `MCP_EVENT_NAMES`
   ([`packages/contracts/src/events-api.ts`](../packages/contracts/src/events-api.ts)).
3. From ChatGPT with the Cloud Harness connector, subscribe to a task or agent
   event, so ChatGPT supplies its own callback URL and secret. Confirm the
   subscription appears in `GET /dashboard/api/v1/event-subscriptions` with
   the expected event name and callback origin, and that the audit log records
   `mcp_event.subscribed`.
4. Run a short `tasks_run` task in a disposable workspace and confirm ChatGPT
   receives the event; the subscription's recent deliveries should show
   `DELIVERED` with no `lastError`.
5. Revoke the subscription through the dashboard revoke route
   (`POST /dashboard/api/v1/event-subscriptions/<id>/revoke`, with the normal
   dashboard session and CSRF token) or unsubscribe from the client, then
   confirm no further delivery and the matching audit entry. Close the
   workspace.

Record the result in the tracking issue as a live receipt: release SHA, date,
client and plan, event name, subscription and event ids, delivery status, and
the revocation outcome. Keep callback URLs, secrets, and payload contents out
of the receipt. Label mock-receiver test runs as mock evidence, never as live
ChatGPT verification.

## Measuring repository-context read latency

[Repository-context reads](mcp-api/github-tools.md#semantics-that-are-easy-to-misread) exist to inspect a repository
without a workspace, and `batch_read` folds several reads into one helper
container. Runner tests prove the container and token counts with a fake
helper. They cannot measure latency, because the fake has no container start
and no network cost. Only an owner-authorized run on a deployed instance can
produce latency figures. Do not quote one from tests or from a local Docker
host.

Run the comparison from one MCP client against one deployed instance. Use a
private test repository the owner has granted to the instance's GitHub App, of
a size you record (files and `repository_info` `sizeKb`). Pick one commit with
`repository_info` and pass it as `sha` to every read, so all runs read the
same objects. Time each call client-side, from the request to the complete
response. Make five runs of each step, discard the first as warm-up, and
report the median and the slowest.

1. **Read path, single reads.** `github_read` with `repository` and, in turn,
   `repository_info`, `tree_list` (whole tree), and three `file_read` calls of
   different sizes.
2. **Read path, one batch.** `github_read` `batch_read` with the same
   `tree_list` and three `file_read` items at the same `sha`.
3. **Workspace path.** `workspace_open` with `repositoryUrl` and the default
   shallow clone, timed until it returns `ACTIVE`. Then time `files_read` of
   the same three files and `workspace_close`. Time the open again with
   `promoteFrom` at the same commit, which adds one `repository_info` read
   before the clone.
4. **Containers.** On the host, count the containers each step starts with
   `docker events --filter label=cloud-harness.managed=true --filter
   event=start` running for the duration of the step. Expect one `gh-helper`
   per single read, one for the whole batch, and a clone helper plus an
   executor for the workspace path.

Record the results in the tracking issue: release SHA, date, instance region,
repository size, client, and per-step median and slowest times with container
counts. Keep the repository name and any output out of the receipt if the
repository is private. Rate limits distort the result, so repeat a run that
returned `GITHUB_RATE_LIMITED` rather than averaging it in.

## Release rollback

Each merge to `main` deploys once. When Release cuts a version, it requests CI
for its `chore(release)` commit and the merge deploy is skipped, so production
runs the tagged tree after that second CI run passes; otherwise the merge
commit deploys right after push CI. If the version commit's CI fails or is
cancelled while it is still the head of `main`, its CI-tested parent merge
deploys instead; once a newer merge lands, that merge's CI decides the deploy. A flaky failure can be
retried with `gh workflow run ci.yml --ref main` while the version commit is
still the head of `main`; a real fix is a new merge, which deploys on its own.
Run **Deploy production** manually (`workflow_dispatch`, optionally with an
explicit 40-character commit SHA) to force a deploy;
[`docs/deployment.md`](deployment.md) owns the decision rule.

An automatic deployment failure restores the prior recorded commit, the
quiesced database/artifact state, the last healthy runtime configuration and
runner-only key files, and rebuilt service images when a prior release exists.
The deploy script records the active configuration only after readiness,
image-identity, and canary checks succeed.

That automatic recovery has two limits worth knowing before you rely on it.

It is fail-closed. If the restore itself fails, `contain_failed_release` in
`deploy/scripts/release-runtime.sh` runs
`systemctl disable --now cloud-harness-mcp.service` and
`compose down --remove-orphans`, deliberately leaving the release **stopped**
rather than serving a half-promoted one.

It cannot run when the deploy process is killed outright. The deploy therefore
never runs inside the caller's session: `cloud-harness-deploy` starts it as the
transient unit `cloud-harness-deploy-<sha>` and only follows its journal. A
dropped SSH connection used to stop the release and then lose the deploy,
because `sudo` (with `use_pty`) answers a dead connection by sending the
command's process group `SIGHUP`, `SIGTERM` and, two seconds later, `SIGKILL`,
before the signal trap could start the rollback. Inside the unit the deploy also
traps `ERR` plus `HUP`, `INT`, `TERM` and `PIPE`, and writes signal-path output
to `/var/lib/cloud-harness/deploy-interrupt.log`.

A `SIGKILL`, OOM kill, or host reboot bypasses every in-process trap, so the
deploy records `/var/lib/cloud-harness/deploy-in-progress` (the previous
release, plus the snapshot once it is complete) before it stops the release and
removes it on every normal exit. A marker left behind means a killed deploy:
the deploy unit's `ExecStopPost` runs `cloud-harness-deploy --recover` after a
kill, and the enabled `cloud-harness-deploy-recover.service` runs it at boot.
Recovery takes the deploy lock and performs the ordinary rollback to the
recorded release and snapshot. A shutdown signal skips the in-process rollback
and leaves the marker for the boot recovery, because Docker is stopping too.
Check `journalctl -u cloud-harness-deploy-recover` after an unplanned reboot.

The deploy script installs itself into `/usr/local/sbin` only after a
successful promotion, so every deploy runs the script of the release it
replaces, and a change to `deploy-release.sh` takes effect from the deploy after
the one that ships it. The installed tooling only moves forward:
`/var/lib/cloud-harness/deploy-tooling-release` records the release it came
from, and promoting a release that is not its descendant (a rollback to an
older commit) keeps the newer scripts and recovery unit.

The deploy compiles the target images while the current release keeps serving,
then stops it, so the outage lasts for the backup and the cached rebuild and
start, not for a cold image build. A failed or interrupted build never stops the
current release: the deploy puts the checkout and the `:local` image tags back
on the recorded release and exits. During that build the checkout and the
`:local` tags already point at the target, so a host reboot in that window
starts the target release without a pre-deploy backup.
A manual:

```bash
sudo /usr/local/sbin/cloud-harness-rollback
```

delegates to the deploy script with the recorded previous release. To deploy a
different known-good commit on `origin/main`, pass its exact
40-character SHA to `/usr/local/sbin/cloud-harness-deploy`. The current
pipeline builds images on the VPS and records local image IDs; it does not pull
an externally attested image digest.

Always verify loopback readiness, HTTPS, dashboard secret readiness, artifact
state, API-key gateway disablement when applicable, and managed-container
cleanup after a rollback. Retain at least one
known-good coherent recovery set; backup retention is an operator policy, not
an automated service feature.

## Owner-Authorized Real-Provider Canary Runbook (Subagents)

To verify live provider connectivity and obtain the operational receipts required for closing Issue #19, execute a bounded canary on isolated staging before general use.

### 1. Preflight and authorization

- Verify exact release SHA, image digests, and staging deployment status.
- Prepare a disposable test repository (no private secrets, PII, or customer data).
- Open the workspace with `networkProfile: "network-none"` so the check needs no attested egress (agents also run on `dependency-access` through the two-phase bootstrap, ADR 0012).
- Configure an operator profile in `/etc/cloud-harness-model-gateway/profiles.json` with low hard caps (`maxCostMicros: 500000`, approximately $0.50 maximum spending ceiling).
- Mount the provider API key exclusively into Model Gateway (`/etc/cloud-harness-model-gateway/provider-api-key`).

### 2. Execution protocol

1. **Spawn & Idempotency:** Call `agent_spawn` with the disposable workspace and curated test prompt. Replay the same idempotency key 3 times; verify identical `agentId` returned, `replayed: true` on subsequent calls, and exactly 1 container/lease created.
2. **Live Execution & Paging:** Call `agent_status` by `agentId` and `idempotencyKey`. Stream and page `agent_logs` via byte cursors. Verify all sensitive tokens/canaries are redacted.
3. **Steering & Cancellation:** Send an `agent_message` (`steer` or `followUp`). Test `agent_cancel`; verify post-order cascading cancellation of any child subagents and exact `Revoke -> Drain -> TERM/KILL -> Remove` order.
4. **Failure & Restart Resilience:** Exercise a controlled runner restart with an active agent; confirm status reconciles to `INTERRUPTED` with `outcomeUnknown: true` without auto-replaying unverified side effects.
5. **Closure & Zero Residual:** Call `workspace_close`. Confirm `docker ps -a` and `docker network ls` show 0 residual agent containers and networks, Model Gateway shows 0 active leases, and workspace directories are deleted only after barrier completion.

### 3. Sign-off and receipts

Record the test evidence (image digests, execution trace, token/cost reconciliation, and zero-residual confirmation) in the tracking issue before signing off on full operational readiness.
