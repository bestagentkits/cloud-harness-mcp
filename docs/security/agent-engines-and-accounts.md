# Agent engine and runtime account security

Part of the [security model](../security-model.md).

## Durable agent engine

`AGENT_DURABLE_RUNTIME_ENABLED` lets an agent run on the pi-durable engine
instead of the default coding runtime. The session store, its claim, and its
bounds are owned by
[`apps/runner/src/durable-session-store.ts`](../../apps/runner/src/durable-session-store.ts)
and [`apps/runner/src/agent-runtime-adapter.ts`](../../apps/runner/src/agent-runtime-adapter.ts):

- The agent container still holds no session state, mount, or database path.
  Every storage call is a bounded request on the existing protocol channel to
  the runner, which keeps one SQLite database per continuation lineage under
  `agent-sessions-v2/` beside its state database, private to the runner user. Only
  an allowlist of storage methods with checked argument shapes runs, at a
  bounded rate and record size.
- The store carries a version marker. A runner refuses a store whose marker
  names another format or version, and databases there without a marker,
  instead of opening them. Lineages an earlier engine wrote under
  `agent-sessions/` are never opened: they count toward the budgets and are
  deleted with their workspace, but cannot be continued, so a rollback finds
  them unchanged
  ([operations](../operations.md#durable-engine-upgrade-pi-durable-130-to-17-and-rollback)).
- One run owns a lineage's store at a time. The run claims it at launch with
  the runner epoch and its depth in the lineage, a continuation claims it at a
  greater position, and a stale or losing run is fenced from every further
  request, also across a runner restart. Each lineage has at most one successor,
  so of two racing continuations only one can claim.
- The model lease is issued per run and is never written to the store; the
  engine reaches the model through the same gateway, lease, and budget as the
  default runtime. Usage counts only what the run itself consumed, and resumed
  work is charged to the continuation's own lease and caps.
- Continuation is never automatic, as for persisted sessions. A continuation
  of a cancelled agent cancels its unfinished work instead of resuming it.
  The flag is read at runner start: turning it off takes a runner restart,
  which stops running agents as any restart does (none resumes on its own),
  and afterwards new durable spawns and continuations are refused.
- Resumed work reruns an interrupted tool call under its original request ID,
  so the runner's effect ledger, not the engine, decides whether a mutation
  already landed. Settling it as interrupted instead would lead the model to
  issue it again under a new request ID that the ledger cannot match.
- The store is bounded on disk by `AGENT_DURABLE_MAX_LINEAGE_BYTES`, and its
  size counts toward the same workspace, owner, and instance session byte
  budgets as persisted logs, measured at runner start and around every commit;
  a run whose commit would pass either, or leaves usage over a budget, ends as
  `LIMIT_EXCEEDED`. A budget can be overshot by at most one commit's growth per
  concurrently writing lineage. A store still over the size cap when its run
  ends leaves the session not continuable. The runner decides this at the end
  of the run, after closing the store checkpointed its write-ahead log, and
  against the cap configured then. A passed aggregate budget does not, because
  it frees up once other stores are deleted. Closing or expiring the workspace deletes its lineage databases,
  including owner marks a crash left half-written, and the reaper deletes a
  lineage's database once retention has purged every session of it. A
  lineage's session rows are deleted only after its files: a failed removal
  fails the close, which leaves the workspace `EXPIRED_RECOVERABLE` rather
  than `CLOSED`, and the retried close removes the files. A failed removal
  after a retention purge leaves the purged rows, so the workspace close
  still finds the lineage.

Accepted risk: the runner depends on the upstream pi-durable package to read
and write these databases. It is pinned in the lockfile, imported only while
the flag is on, and handed JSON data only; with the flag off it is never
loaded. The agent image carries the engine only when built with
`INCLUDE_DURABLE_RUNTIME=true`, so the default image runs no pi-durable code.

The official Codex and Claude Code CLIs of ADR 0015 follow the same opt-in:
only an agent image built with `INCLUDE_MANAGED_CLI_RUNTIMES=true` carries them.
That build installs the exact lockfile versions with their integrity hashes and
no package scripts, runs `npm audit signatures`, then runs only Claude Code's own
install script to place its native binary, and smoke-checks `--version` against the manifest
range with no network and no credentials. The install is root-owned and
read-only in the image, so a CLI cannot update itself at runtime. Repository
code and agent input never choose the package, version or installer.

`AGENT_CODEX_RUNTIME_ENABLED` and `AGENT_CLAUDE_CODE_RUNTIME_ENABLED` let an
agent run on one of those CLIs, in API-key mode unless the owner also opted in
to native login (below). The engine is the
adapter in
[`apps/runner/src/managed-cli-runtime-adapter.ts`](../../apps/runner/src/managed-cli-runtime-adapter.ts)
and the driver under
[`apps/agent-runtime/src/managed-cli/`](../../apps/agent-runtime/src/managed-cli).
In API-key mode it adds no credential, mount or network path:

- The CLI runs in the agent container with that container's confinement
  unchanged: read-only root, no capabilities, an internal network that reaches
  only the Model Gateway, no workspace mount. The `network-none` and
  tool-proxy invariant of `agent_spawn` holds for every engine.
- The CLI's model provider is a loopback relay inside the container that
  forwards one gateway route and adds the run's lease, so the CLI process is
  given only a random per-run relay key. The provider key stays runner-side
  in the Model Gateway; the gateway enforces the lease budget as for Pi.
- The CLI's own shell, file, browser and web tools are turned off, and its only
  tool server is the harness bridge, which forwards each call as an ordinary
  proxied tool request. Even a tool the flags miss acts only on the empty,
  read-only agent container, not on the workspace.
- The child gets an allowlisted environment, its prompt on standard input, and
  its own process group, which cancellation, the deadline and output limits
  terminate. Only translated, schema-checked records leave the container;
  unknown CLI events and its human output are dropped, and failure text is
  redacted and bounded.
- Before a spawn, the runner probes the CLI's version in the agent image (no
  network, same confinement) and refuses one outside the manifest range. The
  agent image build runs each pinned CLI with the driver's exact arguments
  against a loopback stub and fails when the model is offered a tool other
  than the harness bridge's, or when Claude Code calls a route the relay does
  not forward ([`docker/verify-managed-cli-runtimes.mjs`](../../docker/verify-managed-cli-runtimes.mjs)).
- After the probe, every engine (Pi included) passes the same conformance
  check against the action manifest its adapter declares: an engine that
  cannot broker a granted proxy operation, or that declares any native action
  the policy gate cannot decide, is refused with `RUNTIME_UNSUPPORTED` before
  anything is reserved
  ([`runtime-adapters.ts`](../../apps/runner/src/agent-governance/runtime-adapters.ts)).
  The manifest is a declaration; the flags, the bridge and the build check
  above are what keep a CLI's own tools off.
- At tool time every engine's proxied calls pass one command broker
  ([`command-broker.ts`](../../apps/runner/src/agent-governance/command-broker.ts)),
  so whatever the policy gate decides, records or holds for approval applies to
  a managed CLI exactly as to Pi. An operation name outside its routing table is
  refused before the gate or the executor sees it.
- Claude Code's relay forwards only `/v1/messages`. Of the CLI's own headers
  it passes only `anthropic-version` and `anthropic-beta`; its key, session
  and client headers stay in the relay. The gateway accepts only a known
  `anthropic-version` and forwards only the beta flags the pinned CLI was seen
  sending. The gateway's body checks (Bounded Model Requests), not that list,
  keep provider-run tools, MCP servers and stored files out of the request.
  The provider key is sent as `x-api-key` from the gateway alone. The pinned
  CLI does not retry a budget refusal, but it answers a stream cut before
  `message_stop` with one streamed retry and one non-streamed fallback, and
  `CLAUDE_CODE_MAX_RETRIES` does not change that. Each failed request keeps
  its reservation, so one cut can hold up to three reservations, all within
  the lease's budget.

Each managed CLI run also stores a run record beside its agent row: the CLI
version the probe accepted, the manifest adapter revision, the credential mode
(`api-key` or `native-subscription`) and, for a native run, the opaque
connection id. It holds no secret and no path, and is removed with the
workspace's agent rows
([`agent-state-repository.ts`](../../apps/runner/src/agent-state-repository.ts)).
`agent_status` reports it to the agent's own principal as `runRecord`, adding
the account an API-key run was admitted on; the Dashboard BFF projects only
those five fields (`agentProjection` in
[`dashboard-response.ts`](../../apps/api/src/dashboard-response.ts)).

### Native subscription login: the second owner opt-in credential exception

ADR 0015 decision 6b and ADR 0016 section 1a add a second exception to "no
credential inside a harness container", next to the `GH_TOKEN`/`GITHUB_TOKEN`
[runtime secret](tools-secrets-and-storage.md#secrets-management-and-ingest-time-stream-redaction). A provider CLI signed in with a subscription
authenticates itself, so its login cannot stay behind the Model Gateway. The
exception is narrow and off by default:

- **Owner opt-in, per runtime.** `AGENT_CODEX_NATIVE_LOGIN_ENABLED` and
  `AGENT_CLAUDE_CODE_NATIVE_LOGIN_ENABLED`
  ([configuration](../configuration.md#managed-agents)) are off. Off, the runner
  creates no credential home and no egress network, and every
  `agent_spawn.accountConnectionId` is refused with `FEATURE_DISABLED` before
  any connection is looked up. Compose still mounts the empty home root into
  the runner. Turn one on only on a self-hosted instance,
  and only after ADR 0016's open questions are closed for that provider and
  CLI version. Their status is in the table below. Neither provider's
  questions are all closed, and the owner-authorized canary has not run, so
  neither flag should be on in production yet.
- **Own connection only.** The runner's `CredentialBroker`
  ([`credential-broker.ts`](../../apps/runner/src/credential-broker.ts)) re-reads
  the caller's own connection at spawn and again at launch. Another
  principal's connection is `NOT_FOUND`, a revoked or disabled one is
  `FORBIDDEN`, and one that is not signed in is `AUTHORIZATION_REQUIRED`, all
  before any row, lease, network or container exists. There is no fallback to
  another connection or member.
- **One home, one container.** Each connection has one isolated home per
  runtime under `AGENT_NATIVE_LOGIN_HOME_ROOT`, in directories the runner owns
  with mode 0700. Only the per-runtime leaf is handed to the agent uid
  (10001), so that agent's CLI can refresh its own login. The runner never
  reads, copies or exports what the CLI writes there. That leaf is
  bind-mounted read-write into that agent's container alone, by
  [`agent-launcher.ts`](../../apps/runner/src/agent-launcher.ts), and into the
  short-lived sign-in container of that connection described below. It never goes
  into a workspace executor, a tool sandbox, a helper, another connection's
  session, a log, a trace, a result or the browser. A test checks that no
  other runner module names the mount. The home path never appears in an
  error, a run record or an agent projection: filesystem failures are reported
  as a path-free `UNAVAILABLE`, and a native run's failure reason is fixed text,
  never the CLI's own error output. Revoking or deleting the
  connection removes its home.
- **Provider hosts only.** A native-login agent container still runs on its
  own `--internal` network, but the Model Gateway never joins it. Instead the
  runner starts a per-agent egress proxy
  ([`native-login-egress.ts`](../../apps/runner/src/native-login-egress.ts),
  program
  [`provider-egress-proxy.ts`](../../apps/agent-runtime/src/provider-egress-proxy.ts)).
  The proxy runs from the agent image with the agent container's hardening,
  no mount and no secret. It joins the agent network and a runner-created
  bridge (`AGENT_NATIVE_LOGIN_EGRESS_NETWORK`: not internal, no IPv6, no
  inter-container traffic). It tunnels only HTTPS `CONNECT` on port 443, only
  to that runtime's exact provider hosts (no subdomains, no IP literals), and
  only to public IPv4 addresses. It holds at most 64 tunnels at once, refuses
  a tunnel that is not established within 15 seconds, and closes one idle for
  5 minutes. The agent container has no route to anything else and no DNS of
  its own.
- **Revocation ends running agents.** Revoking or deleting a connection makes
  the runner cancel every unfinished agent whose run record names it, through
  the normal cancel path: the agent container and its egress proxy are
  terminated and removed, and the agent ends `CANCELLED` with the cleanup
  reason "the native login connection this agent ran on was revoked". The
  run's home is then removed with the connection. An agent between the
  spawn and the launch fails at the launch-time check instead.
- **Attested per start, fail closed.** Before the reservation, the runner
  creates the shared egress bridge if it is missing, then checks that it has
  that shape and was created by this runner. Before the agent container exists, it inspects the started proxy:
  image, exact allowlist, read-only root, dropped capabilities, no mount, and
  exactly the two networks. It also checks that the agent network is internal
  and that the proxy is its only member. Any failure is
  `DEPENDENCY_EGRESS_UNAVAILABLE`. Nothing falls back to the gateway, to
  `dependency-access` or to a raw bridge. This attestation is Docker
  inspection plus the proxy's own allowlist, not the host-firewall rules that
  attest `dependency-access`.

| Runtime | Hosts | Source |
| --- | --- | --- |
| `claude-code` | `api.anthropic.com`, `claude.ai`, `platform.claude.com` | The "Network access requirements" table of [Claude Code network configuration](https://code.claude.com/docs/en/network-config), checked 2026-12-17: API requests, claude.ai account authentication, and OAuth token exchange, refresh and revocation. Telemetry and error-report hosts are left out, and the driver turns that traffic off. |
| `codex` | `chatgpt.com`, `auth.openai.com` | The [Codex authentication docs](https://learn.chatgpt.com/docs/auth) list no hosts. The hosts come from the [openai/codex](https://github.com/openai/codex) source: ChatGPT-mode model requests go to `https://chatgpt.com/backend-api/codex`, and token refresh goes to `https://auth.openai.com/oauth/token` (`codex-rs/login/src/auth/manager.rs`), checked 2026-12-17 against the `rust-v0.178.0` release tag (commit `fa33ba54`), which is the pinned 0.178.0: the default ChatGPT base URL is `https://chatgpt.com/backend-api/`, and refresh, revocation and the login issuer are on `auth.openai.com`. That release also names `ab.chatgpt.com` (the default OTLP metrics exporter in release builds, `codex-rs/otel/src/config.rs`), `github.com` (plugin sync) and `api.github.com` (update checks). They are telemetry or maintenance hosts, not model or login hosts, so they are deliberately left out and blocked, since matching is exact. The default HTTP client keeps the transport's proxy behaviour (`codex-rs/login/src/auth/default_client.rs`), but model requests can also use a Responses WebSocket transport whose proxy handling was not traced, so `HTTPS_PROXY` use and whether a blocked telemetry export affects a run stay for the owner canary. |

The risk is stated plainly. Repository-controlled code that runs inside that
agent container can read the login for the session's lifetime: tool results,
and any CLI tool the flags miss, run there. By turning the flag on, the owner
accepts that exposure for the repositories they run with it. The allowlist is
not an exfiltration boundary. The provider hosts are CDN-fronted and accept
any account, so code that can read the login can send it, or the workspace's
data, to the same provider under another account. Other limits:

- The home persists across runs of the same connection. A run writes its own
  files only into its private run directory. Codex runs with
  `--ignore-user-config` and a file credential store, and Claude Code with its
  built-in tools off and a strict MCP configuration. A file a run plants in
  the home could still be read by the CLI on that connection's next run.
- The run still takes a Model Gateway lease and reserves its cost cap, but the
  CLI never calls the gateway. The gateway's token and cost caps are therefore
  not enforced on a native run, and the provider's own subscription limits
  apply instead.
- A native-login agent cannot spawn mission members (`NOT_SUPPORTED`). A child
  would run on a different credential.
- Claude Code uses the same native-login path behind
  `AGENT_CLAUDE_CODE_NATIVE_LOGIN_ENABLED`. A native run skips the model
  profile's API check, because it never reaches the Model Gateway; in API-key
  mode Claude Code needs an Anthropic Messages profile.
- **Sign-in.** The owner signs a connection in from the Dashboard Runtime
  accounts page. The runner runs the pinned CLI's own device-code login
  ([`native-signin.ts`](../../apps/runner/src/native-signin.ts)) in a short-lived
  agent-image container. That container has the agent container's hardening,
  that connection's home as its only mount, and the same attested
  provider-only egress proxy, and it fails closed with the same
  `DEPENDENCY_EGRESS_UNAVAILABLE` checks. The runner reads only the CLI's
  stdout and relays exactly two values to the browser: the verification URL,
  which must equal the CLI's fixed address, and a one-time code matching a
  strict shape. Everything else, including stderr, is dropped unread. The
  code is cleared once the sign-in ends. The connection becomes `active` only
  when the CLI exits successfully after the provider issued its login. The
  runner never reads the home to decide this.
- Each connection has one open sign-in at a time, bounded by the CLI's
  15-minute expiry. Revoking or deleting the connection, cancelling, or a
  runner shutdown stops the container. The runner's startup agent reconcile
  removes a sign-in container that a crash left behind.
- Only Codex has such a flow. Codex 0.178.0 `codex login --device-auth`
  reaches only `auth.openai.com`
  (`codex-rs/login/src/device_code_auth.rs` at `rust-v0.178.0`, checked
  2026-12-17). Claude Code 2.1.348 shows no device-code flow in
  `claude auth login --help` or `claude setup-token --help`, and its binary
  asks for a code to be pasted back ("Paste code here"). Neither command was
  run. Its sign-in is therefore reported `unsupported` and tracked in #863.

ADR 0016 open questions for native login. Each one was checked on 2026-12-17
against the source named in its row, for the pinned Claude Code 2.1.348 and
Codex 0.178.0:

| Question | Claude Code | Codex |
| --- | --- | --- |
| 1, 2. Headless use of a subscription login | Source recorded, not closed. [Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance) lets an end user sign the unmodified binary in with their own subscription, including where a platform hosts Claude Code. It forbids a developer routing requests through plan credentials on behalf of their users, or collecting, storing or intermediating them, and says advertised plan limits assume ordinary, individual use. It does not address `-p` automation on a self-hosted harness, and it documents no per-account concurrency limit. The owner's decision on #717 covers use under the terms. | Source recorded, not closed. [Non-interactive mode](https://learn.chatgpt.com/docs/non-interactive-mode) says `codex exec` reuses saved CLI authentication and that API keys are the right default for automation. It says to use ChatGPT-managed auth only when a job must run as your Codex account, and not to use that workflow for public or open-source repositories. It does not describe device-code login. Run a Codex login only on the owner's private repositories. |
| 3. Quota interface | Closed for exhaustion only, pending the canary. [`SDKRateLimitEvent`](https://code.claude.com/docs/en/agent-sdk/typescript#sdkratelimitevent) (Claude Code 2.1.181 or later) is documented for the SDK message stream, which [`claude -p --output-format stream-json`](https://code.claude.com/docs/en/headless) emits. It has not been observed from the pinned binary. It is the one signal read. Its `resetsAt` has no documented unit, and its `utilization` and warnings have no harness threshold, so neither is used. | Open. The documented `codex exec --json` events carry no usage window or reset, so nothing is read. |
| 4. Logout and revocation | Open: the canary has not run. | Open: the canary has not run. |
| 5. Credential storage | Recorded above (`CLAUDE_CONFIG_DIR`). | Recorded above (`CODEX_HOME`, file store). |
| 6. Organization credentials | Not used: a native login is never granted. | Not used: a native login is never granted. |

- **Exhaustion stays on the same login.** A native run never fails over, and
  no waiting-for-quota state exists yet. That status belongs to #416, and the
  checkpoint and resume path to #682 and #726. When Claude Code's documented
  `rate_limit_event` reports `credits_required`, the run ends `FAILED` with a
  fixed reason. With account admission on, the runner stores exhausted quota
  evidence for that login with no reset time
  ([`runtime-account-health.ts`](../../apps/runner/src/runtime-account-health.ts)).
  New spawns on the same login are refused with `QUOTA_EXHAUSTED` until the
  evidence goes stale. The harness never substitutes another login or
  account. The report comes from the agent container. A native login belongs
  to one principal and is never granted, so forged evidence only refuses the
  forging principal's own login. API-key and organization accounts ignore
  the report.

### Runtime account ownership and member grants

ADR 0016 section 2 separates personal from organization connections. The
executable owners are
[`runtime-account-connection-store.ts`](../../apps/runner/src/runtime-account-connection-store.ts)
and [`credential-broker.ts`](../../apps/runner/src/credential-broker.ts), with
negative tests in
[`runtime-account-grants.test.ts`](../../apps/runner/test/runtime-account-grants.test.ts).

- **Personal connections are never shared.** An API-key or native-subscription
  connection serves only its owner. A native login can never be granted, so
  its home is never mounted into another member's session.
- **Organization credentials are granted per project.** An organization
  connection uses the `organization` auth mode. It references a credential in
  the administering principal's encrypted model credential store. The
  administrator grants it to a member for one project. The project id is in the
  administrator's own project namespace, because projects are per owner today.
  A member's run qualifies only when it is admitted into that project. Grants
  live in their own table and carry identifiers only.
- **Owner opt-in.** `AGENT_RUNTIME_ACCOUNT_GRANTS_ENABLED`
  ([configuration](../configuration.md#managed-agents)) is off by default. Off, no
  organization account or grant can be created and an existing grant is not
  honoured. Revoking a grant or removing a member always works.
- **Verified project.** A grant's project id must be a well-formed `prj_` id
  and an active project of the administrator. Any other project, including one
  the member owns, reads as `NOT_FOUND`.
- **API keys stay in the runner at run time.** The broker authorizes the
  member's grant for the run's project first. It then decrypts the credential
  as the administering principal, for the Model Gateway hand-off only. The key
  is never copied to the member, never stored in the grant, and never enters an
  agent container or a workspace executor.
- **No existence leak.** A connection the caller neither owns nor holds a
  grant on reads as `NOT_FOUND`, exactly like a missing one. This also covers a
  grant for another project, a revoked grant and a removed member.
  Administration (grant, revoke, delete, preflight, listing grants) is owner
  only, and a grantee gets the same `NOT_FOUND`.
- **Revocation.** Granting, revoking a grant, and removing a member each bump
  the connection's grant revision in the same transaction, so every later
  admission re-checks it. Revoking a grant or removing a member ends that
  member's unfinished agents on the connection, through the same cancel path as
  a connection revocation. Revoking or deleting the connection ends the agents
  of the administrator and of every grantee.
- **Reconnect.** The owner can re-point an API-key or organization connection
  at another stored key of the same owner and provider, which makes it active
  again. A native connection returns to `auth_required` and signs in again into
  its own home. Each reconnect bumps the grant revision. A revoked or disabled
  connection is final.
- **Pools.** A pool lists only its owner's own connections. A connection the
  owner merely holds a grant on cannot be pooled, so personal subscriptions of
  several members are never gathered into one pool. Pools are metadata with a
  generation that every change bumps. Nothing selects through them yet.
- **Audit, fail closed.** Account changes are audited as
  `runtime_account.organization_created`, `runtime_account.organization_revoked`,
  `runtime_account.organization_deleted`, `runtime_account.grant_created`,
  `runtime_account.grant_revoked`, `runtime_account.member_removed` and
  `runtime_account.reconnected`. Each record carries the connection id, the
  grant revision and, for grants, the grantee and project, never a secret. A
  broken audit store never keeps access alive:
  - Access-widening changes (creating an organization account, granting,
    reconnecting) fail closed. The audit event is written in the same
    transaction as the change. If the write fails, the change rolls back with a
    retryable `UNAVAILABLE`.
  - Access-narrowing changes (revoking a grant, removing a member, revoking or
    deleting an account) always commit, and the affected agents are ended. The
    audit event is written after the commit. If that write fails, the event is
    kept in `runtime_account_pending_audits`. It is retried on runner start,
    after the next successful narrowing audit, and by
    `RuntimeAccountConnectionStore.flushPendingAudits`.

  Every failed audit write is logged as a structured error with identifiers
  only. There is no runner health signal for pending audits yet:
  `pendingAuditCount()` is the hook for one, and a non-empty pending table
  means the audit trail is behind.

Limits of this release:

- There is no member or team entity yet. A grant names the grantee's
  principal id directly.
- No run can pay with an organization connection yet. With
  `AGENT_RUNTIME_ACCOUNT_ADMISSION_ENABLED` on, account admission
  (`apps/runner/src/runtime-account-admission.ts`) checks a grant against the
  run's project, which the runner derives from the workspace's project binding
  and never takes from the caller. It then refuses an entitled grantee
  explicitly with `GRANTEE_NOT_YET_SUPPORTED` (`NOT_SUPPORTED`). Grantees
  cannot be admitted until two things exist: the Model Gateway paying with a
  granted credential, and a shared project model. Today the gateway pays only
  with the run's own model profile credential, and a grantee's workspace is
  bound to the grantee's own projects, never the account owner's
  ([#868](https://github.com/bestagentkits/cloud-harness-mcp/issues/868)).
- Admission pins every admitted run's connection, grant revision and project
  in `agent_account_admissions`. A grant revocation passes its project, so it
  will end only the member's runs in that project once grantees can be
  admitted; today no admitted run uses a grant. Revoking or deleting the
  connection, or removing the member, ends every run on it. This includes runs
  admitted before the owner turned admission off.
- There is no MCP tool or Dashboard surface for grants. The Dashboard UI is
  tracked as #397 PR 5.

### Runtime account health signals

With account admission on, upstream health
([`runtime-account-health.ts`](../../apps/runner/src/runtime-account-health.ts))
is fed by the turn ends an admitted agent reports. Those reports come from the
agent container, which runs repository-controlled code, so that code can forge
them: it can report rate limits or provider errors that never happened, or
successes that hide real ones. The harness therefore treats them as
self-reported and bounds their blast radius to the principal's own spawns:

- A forged rate limit cools down only the account the forging run was admitted
  on, which belongs to that run's principal. A forged exhaustion counts only
  on a native subscription login, which is personal and never granted, so it
  refuses only that principal's own login until the evidence goes stale.
- The provider circuit is kept per principal and provider (per account for a
  `custom` endpoint). One principal's reports, failures or successes, never
  open or close another principal's circuit.
- Health only refuses new admissions with retryable reasons. It never stops a
  running agent, never marks an account signed out or revoked, and never
  decides which identity pays.
- The circuit counts only a provider 5xx status the Model Gateway itself
  received on the run's lease. The runner reads it over the gateway control
  socket after a failed turn
  ([`agent-gateway-control.ts`](../../apps/runner/src/agent-gateway-control.ts)),
  so it never comes from the agent container: an error class matched from
  text, a status the agent claims and the gateway's own refusals never count.
  Repository code can still trigger real provider errors with its own
  requests, or withhold the failed turn that prompts the read, but either one
  affects only its own principal's circuit. The gateway keeps the last 32
  such statuses per lease, as numbers with a profile id, and no provider text.
- With `MODEL_GATEWAY_PRECOMMIT_FAILOVER_ENABLED` on, a lease may name up to
  two failover profiles. Each must have the same provider, model and route
  as the lease's own profile and be paid by a different credential. A request
  moves to the next one only when the provider refused it (401, 429 or a
  5xx) before any byte reached the agent. The discarded answer is never
  forwarded, and each credential is still sent only to its own profile's
  upstream and checked against that answer. Each attempt is reserved on the
  same lease, so a failover never resets the budget. The gateway already
  refuses stored conversations, previous responses and file ids, and a
  request that carries other provider-issued state (encrypted reasoning,
  signed or redacted thinking blocks, item references, stored prompts) is
  never failed over. When the grant cannot reserve the next attempt, the
  provider's own answer is committed instead of a budget refusal,
  so no such state is replayed on another account. The agent id still goes
  to the next account in the provider's session header when the provider
  asks for one. Only the runner can name failover profiles, and it names
  none yet.
- Health rows hold identifiers, counts and timestamps only, no provider text
  or secret, and are capped. A live cooldown, open circuit or exhausted quota
  window is never evicted to make room; a new signal is dropped instead.
