# Configuration

Copy [`.env.example`](../.env.example) to an ignored `.env` for local Compose,
or use the root-owned production file described in the
[deployment guide](deployment.md). Replace every `change-me` value with an
independent random secret. Do not commit runtime environment files.

The executable configuration authorities are:

- API loading and `_FILE` secret behavior:
  [`apps/api/src/config.ts`](../apps/api/src/config.ts)
- Runner loading, including optional GitHub App assembly:
  [`apps/runner/src/config.ts`](../apps/runner/src/config.ts)
- Types, validation, allowed ranges, and code defaults:
  [`packages/contracts/src/config.ts`](../packages/contracts/src/config.ts)
- Local/production wiring and host overrides:
  [`compose.yaml`](../compose.yaml) and
  [`compose.production.yaml`](../compose.production.yaml)
- Maintained operator baseline: [`.env.example`](../.env.example)

Use those files when an exact default or allowed range matters; this document
records the decisions behind the settings rather than copying a second mutable
inventory.

## Deployment capability profiles

`CLOUD_HARNESS_PROFILE` (`minimal`, `standard` or `autonomous`) bundles
defaults for feature flags that already exist, so turning on a tier does not
mean coordinating a dozen variables. Set it once in the env file that the
`api` and `runner` share.

- `minimal` (the default when unset) applies nothing. A deployment that never
  sets the variable reads exactly the flags it did before.
- `standard` defaults traces, notifications, packages, agent session
  persistence and Agent Events v2 on. Turning packages on does not approve
  installs: `PACKAGES_APPROVAL_MODE` keeps its own `required` default, so every
  toolbox install still waits for an owner decision before it is applied.
- `autonomous` adds policies, automations, coding automations, approvals,
  autonomy, missions and a fixed allowlist of Decision Plane purposes:
  `failure-classification`, `mcp-routing` and `execution-risk`. Setting the
  purposes makes no call by itself: a purpose runs only for an owner who
  stored a TypeSafe key, and `TYPESAFE_EGRESS=off` stops every call. Every
  other purpose (`context-selection`, `supervision`, `test-selection`,
  `failure-diagnosis`) sends data the first three never send, so an operator
  lists it in `DECISION_PLANE_PURPOSES` explicitly; an upgrade never turns a
  new purpose on.

The executable list is `deploymentProfileDefaults()` in
[`packages/contracts/src/deployment-profile.ts`](../packages/contracts/src/deployment-profile.ts).

Precedence is deliberate:

- A variable you set always wins, including an empty value. `FLAG=false`
  stays the kill switch under every profile.
- A profile never defaults a dependent flag on when you explicitly turned off
  its prerequisite. With `AUTOMATIONS_ENABLED=false`, `autonomous` leaves
  `AGENT_CODING_ENABLED` and `AGENT_APPROVALS_ENABLED` off instead of failing
  startup, so rolling back one flag never needs a second edit.
- A profile never sets anything else: network profile, egress attestation,
  `AGENT_CODING_PACKAGE_INSTALL_ENABLED`, authentication, CSP and the CSRF
  and Origin checks keep their own defaults. It does not configure managed
  agents either; those still need `AGENT_IMAGE`, `AGENT_GATEWAY_URL` and the
  model profiles.
- The merged result goes through the same schema validation as before, so an
  explicit flag without its prerequisites still fails startup.
- An unknown value fails startup on both services.

The runner logs which flags the profile defaulted (names only) to stderr at startup.
`cloudharness doctor` (or `cloud-harness doctor` inside the runner) prints the
effective profile, the flags it defaulted and the flags set explicitly.

### `doctor` and `connect`

The runner image ships a small operator CLI,
[`apps/runner/src/cli/cloud-harness.ts`](../apps/runner/src/cli/cloud-harness.ts).
`cloudharness doctor` and `cloudharness connect <client>` run it in the
running runner container, which holds the Docker authority it checks.

- `doctor` checks the deployment profile, runner configuration, Docker
  authority, dependency-access egress attestation, GitHub authorization, the
  authentication mode and OAuth redirect settings, and the agent model
  profiles. It exits non-zero when a check fails. `--json` prints the same
  report as JSON.
- `connect <claude|codex|cursor|gemini|chatgpt>` prints the client
  configuration for this instance, on `/mcp?profile=core` by default
  (`--full` for every tool). It picks the lane from `AUTH_MODE` and
  `API_KEY_AUTH_ENABLED`; `--lane oauth|api-key|bearer` and `--url <origin>`
  override it.

Both print whether a secret is present, never its value. `connect` never
reads a token: every credential appears as a reference to
`CLOUD_HARNESS_MCP_TOKEN`, which the user exports on their own machine, and
`doctor` passes every line through a redaction of the configured secret
values in case an error message quotes one.

## Authentication and request policy

`AUTH_MODE` selects one mutually exclusive deployment contract:

- `owner-bearer` is the default. `MCP_BEARER_TOKEN` authenticates the one
  configured `OWNER_ID`, and the browser dashboard is disabled.
- `cloudflare-access` trusts only a verified Cloudflare Access assertion for
  identity. Configure the issuer, application audience, and JWKS URL from the
  same Access application, remove the owner bearer, and protect both `/mcp`
  (including the workspace-bound `/mcp/workspaces/<workspaceId>` paths) and
  `/dashboard` at the Access edge. GitHub and Google are Access identity
  providers; Cloud Harness does not integrate their login tokens directly.
- `oidc` trusts only an RS256 bearer token from one external OAuth
  authorization server, such as TOSE for instances it hosts. Remove the owner
  bearer and every Cloudflare Access setting. There is no browser dashboard in
  this mode; see [OIDC bearer tokens](#oidc-bearer-tokens).

The exact required/forbidden combinations are owned by
[`packages/contracts/src/config.ts`](../packages/contracts/src/config.ts).
Access is appropriate only for one owner or a named set of mutually trusted
operators in one security domain; it does not turn the shared executor host
into a hostile multi-tenant service. Dashboard mutations also require an exact
allowed same-origin request and a short-lived CSRF session. The owning request
paths are [`apps/api/src/auth.ts`](../apps/api/src/auth.ts) and
[`apps/api/src/dashboard-security.ts`](../apps/api/src/dashboard-security.ts).

### OIDC bearer tokens

In `oidc` mode the API accepts `Authorization: Bearer <jwt>` on `/mcp`,
`/mcp/workspaces/<workspaceId>` and `/mcp-gateway`, and nothing else
authenticates a request. The authorization server decides who may connect when
it issues the token; Cloud Harness keeps no allowlist and maps each verified
token straight to an operator principal.

| Variable | Required | Decision |
|---|---|---|
| `OIDC_ISSUER` | yes | HTTPS issuer. A token's `iss` must equal it exactly. |
| `OIDC_AUDIENCE` | yes | This instance's canonical HTTPS URL, without credentials, query, fragment, or a trailing slash. A path is allowed but not expected; use the bare origin, such as `https://ch.example.com`, not the `/mcp` endpoint. A token's `aud` (string or array) must contain it exactly, so a token issued for another instance is refused. |
| `OIDC_JWKS_URL` | yes | HTTPS JWKS endpoint of the issuer. A key is used without refetching for 5 minutes after a fetch, and the key set is refetched early when an unknown `kid` arrives. A successful fetch drops every cached key it no longer lists. While the endpoint fails, keys from the last successful fetch stay usable for up to 15 minutes. |
| `OIDC_REQUIRED_SCOPE` | no, `cloudharness:operator` | One RFC 6749 scope token that the space-separated `scope` claim must contain. Refused when set in another mode. |

Token claims read by Cloud Harness:

| Claim | Use |
|---|---|
| `iss` | Must equal `OIDC_ISSUER`. |
| `aud` | Must contain `OIDC_AUDIENCE`. |
| `sub` | Non-empty stable user identifier. The principal is the pair (`OIDC_ISSUER`, `sub`), so workspaces stay owned by the same person across tokens. |
| `exp` | Required integer; a token is refused from that second on, with no clock-skew allowance. |
| `nbf` | Optional; honoured when present. |
| `scope` | Must contain `OIDC_REQUIRED_SCOPE`; a valid token without it receives 403 `insufficient_scope`. |
| `email`, `name` | Optional display values recorded on the principal; never used for authorization. |

The JOSE header must name `alg: RS256`, a `kid`, and `typ: at+jwt` (RFC 9068;
`application/at+jwt` is accepted too, case-insensitively), so an ID token or
another JWT signed by the same issuer cannot stand in for an access token. JWKS
keys are used only when they declare `kty: RSA`, `alg: RS256`, `use: sig` and a
`kid`. Other claims, such as `jti` or issuer-specific workspace hints, are
ignored.

The authorization server must therefore issue access tokens that carry
`typ: at+jwt` and an `aud` equal to `OIDC_AUDIENCE` byte for byte. MCP clients
may send the RFC 8707 `resource` parameter with a trailing slash or with the
`/mcp` path; the authorization server normalizes it to the canonical URL before
it sets `aud`, because Cloud Harness refuses both variants.

Revocation is bounded by token lifetime. Cloud Harness does not introspect
tokens, so removing a person from the authorization server's allowlist takes
effect only when the tokens already issued to them expire. Keep the access-token
lifetime at 10 minutes or less and re-check the allowlist on every refresh. A
signing key withdrawn from the JWKS stops being accepted at the next successful
key fetch, at most 5 minutes later, or up to 15 minutes later while the JWKS
endpoint is failing.

Because a key that a successful fetch no longer lists stops verifying within 5
minutes, the authorization server rotates signing keys in this order:

1. Publish the new key in the JWKS before signing any token with it. Until a
   fetch returns it, Cloud Harness rejects tokens carrying the new `kid` and
   remembers that `kid` as unknown for 30 seconds.
2. Sign new tokens with the new key.
3. Keep the retired key published until every token it signed has expired: the
   access-token lifetime after the last token it signed, plus 5 minutes of
   margin. Then remove it.

During a rollout every JWKS replica serves the superset of the old and new keys.
A replica that still serves an older set makes the fetch that reaches it drop
the keys it lacks.

A request without a valid token receives `401` with
`WWW-Authenticate: Bearer resource_metadata="<url>"`, plus
`error="invalid_token"` when a token was presented. The URL is the RFC 9728
location for `OIDC_AUDIENCE`: `https://<host>/.well-known/oauth-protected-resource`,
followed by the audience path if it has one. The API serves the protected
resource metadata there, naming `OIDC_AUDIENCE` as the `resource` and
`OIDC_ISSUER` as the only authorization server, so MCP clients can discover
where to sign in. The other modes serve no such document.

`/dashboard` returns 404 in this mode. Features that need a dashboard operator
are therefore unavailable: privileged executor commands, package approvals,
GitHub App installation links, and dashboard-managed secrets. A workspace can
still clone public repositories and use the model gateway. The verifier lives in
[`apps/api/src/access-jwt-verifier.ts`](../apps/api/src/access-jwt-verifier.ts),
the middleware in [`apps/api/src/auth.ts`](../apps/api/src/auth.ts), and the
metadata document in
[`apps/api/src/protected-resource-metadata.ts`](../apps/api/src/protected-resource-metadata.ts).

### Dashboard UI rollout

`CLOUD_HARNESS_DASHBOARD_UI` selects which dashboard `/dashboard` serves in
`cloudflare-access` mode: `legacy` (the default when unset) or `react`, the
rebuilt app in `apps/dashboard`. The flag exists so the React app can ship dark
and be rolled back by recreating only the `api` container
([deployment](deployment.md#rollback-or-disable-the-route)); with `legacy` and no canary cookie the API
answers byte-for-byte as before. Appending `?ui=react` or `?ui=legacy` to any
Dashboard page pins one browser to that UI through an `HttpOnly`, `Secure`,
`SameSite=Lax` cookie and redirects back to the same page without the
parameter, so an operator can canary the React app without changing the
instance.

Do not set `react` for the whole instance until the React app reaches parity
(phase P6 of the rollout): deep links the BFF generates and the OAuth callback's
redirect targets still point at legacy pages the React app does not route yet,
so they would land on its 404 page. Use the per-browser canary until then.

The React shell keeps the same Host, Origin, Access, and CSRF boundary and adds
only a per-response style nonce and `font-src 'self'` to its CSP
([security model](security/dashboard.md#dashboard-20-react-shell)). Both shells
render the `ch-dashboard-theme` cookie, set by the Dashboard preferences API,
before first paint; browser storage only mirrors it. The API validates the
build's Vite manifest at startup and logs one line naming the shell mode and
the canary state (`enabled`, `disabled` when no build is shipped, or
`disabled-invalid-manifest`): an invalid build fails startup under `react`,
and under `legacy` it disables the canary while legacy keeps serving. Only the
React routes the API allowlists answer 200; other Dashboard navigations get a
404 rendered by the React not-found page, and the BFF, OAuth callback, assets,
and MCP routes are never answered by the shell. Owners:
[`apps/api/src/dashboard-react-assets.ts`](../apps/api/src/dashboard-react-assets.ts)
and [`apps/api/src/dashboard-security.ts`](../apps/api/src/dashboard-security.ts).

`RUNNER_TOKEN` is independent of either public authentication mode and is used
only from API to runner. Secret-valued settings accept their documented
`_FILE` form and must meet schema length/placeholder checks.

### Dashboard webchat (Dewee)

The Dashboard webchat BFF under `/dashboard/api/v1/dewee/` proxies the
dewee-webchat HTTP contract to a Dewee gateway. It is configured on the `api`
service only:

- `DEWEE_GATEWAY_URL`: the gateway origin. It must be `https`; cleartext
  `http` is accepted only for a loopback host.
- `DEWEE_GATEWAY_TOKEN`: the server-side gateway token.
- `DEWEE_WEBCHAT_SECRET`: at least 32 characters. It signs the per-operator
  visitor tokens the widget holds and derives each operator's visitor id.
  Rotating it orphans existing webchat conversations (see the
  [security model](security/dashboard.md#dashboard-webchat-dewee)).
- `DEWEE_AGENT_ID` (default `cloud-harness-operator`): the only agent the
  widget can reach. It cannot be switched from the browser.
- `DEWEE_TENANT_ID` (optional): for a multi-tenant gateway.
- `DEWEE_CHAT_TIMEOUT_MS` (default 180000): bounds one agent run.

Set the URL, token and secret together. A partial set fails API startup, and
leaving all three unset disables every webchat route with
`503 dewee_disabled`. Unsetting them and recreating the `api` container is the
kill switch.

The `api` service has no host mounts, so put the two secrets in the runtime env
file. The `_FILE` forms work only where a file is actually mounted. Compose
blanks both secrets on the runner, which shares that env file, and
`scripts/verify-compose-boundaries.mjs` asserts that no other service names a
`DEWEE_` setting.

In production the three required settings go in
`/etc/cloud-harness-mcp/runtime.env`, next to the other `api` settings; the
[deployment guide](deployment.md#enable-the-dashboard-assistant-dewee) has the
order. The React Dashboard shows its Assistant button either way; while the
settings are unset, every request the widget makes answers `503 dewee_disabled`.

The data flow and its risks are in the
[security model](security/dashboard.md#dashboard-webchat-dewee). The executable
owners are
[`packages/contracts/src/config.ts`](../packages/contracts/src/config.ts) and
[`apps/api/src/dashboard-dewee-router.ts`](../apps/api/src/dashboard-dewee-router.ts).

The owner chooses where the assistant opens under Display preferences: the
floating popup (the default) or a pane docked beside every page. The choice is
a browser-local display preference like text size; nothing about the
conversation is stored with it.

### Dashboard-managed API-key gateway

The static-client lane is an opt-in extension of `cloudflare-access`, not a
third authentication mode. `API_KEY_AUTH_ENABLED=true` requires all of:

- `API_KEY_GATEWAY_ACCESS_AUDIENCE`, the audience of the separate Access
  application scoped to the `/mcp-api-key` path (which also covers the
  `/mcp-api-key/gateway` subpath);
- `API_KEY_GATEWAY_SERVICE_SUBJECT`, the normalized `cf-service:` subject
  observed from the dedicated Worker service token; and
- `API_KEY_GATEWAY_PUBLIC_URL`, the client-facing Worker URL, currently
  `https://api.harness.zuey.me/mcp`. The dashboard derives the API-key lane's
  MCP gateway URL from its origin plus `/mcp-gateway`.

The gateway audience must differ from the main `/mcp` and `/dashboard`
application audience. Partial configuration and enabling this lane in
`owner-bearer` mode fail validation. The exact combinations and subject shape
are owned by
[`packages/contracts/src/config.ts`](../packages/contracts/src/config.ts).

The Worker stores `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` as
Cloudflare Worker secrets, never in the runtime environment, Wrangler
manifest, or repository. They belong only to the Service Auth policy of the
path-scoped gateway application. Its manifest also owns an aggregate
Cloudflare Rate Limiting binding shared by both fixed gateway paths: 600 requests per
60 seconds in each Cloudflare location. Limiter exhaustion returns JSON `429`;
a missing or failed binding returns JSON `503`. This eventual, edge-local cap
is defense in depth; the origin's per-credential limits remain authoritative.
The secret-free route and proxy contract are owned by
[`apps/api-key-gateway/wrangler.jsonc`](../apps/api-key-gateway/wrangler.jsonc)
and
[`apps/api-key-gateway/src/gateway.ts`](../apps/api-key-gateway/src/gateway.ts).

### agentkit.best sign-in

`AGENTKIT_AUTH_ENABLED=true` adds agentkit.best as an extra sign-in lane in
either `AUTH_MODE`; the existing lane keeps working unchanged. It needs:

- `AGENTKIT_AUTH_RESOURCE`, the resource registered on agentkit.best
  (`https://harness.agentkit.best/mcp` for the first-party instance). Its host
  must be in `API_PUBLIC_HOSTS`, must differ from the API-key gateway host, and
  must not be covered by the Cloudflare Access application. The API serves
  only the agentkit.best lane on that host.
- `AGENTKIT_AUTH_SUBJECTS`, a comma-separated list of the agentkit.best account
  IDs (`sub`) this instance accepts. agentkit.best lets any account sign in, so
  a valid token for an unlisted subject gets `403`.
- `AGENTKIT_AUTH_ISSUER` defaults to `https://agentkit.best`; change it only for
  a staging authorization server.

Route the hostname to the ingress like the main hostname (the tunnel ingress is
path-agnostic). Validation rules are owned by
[`packages/contracts/src/config.ts`](../packages/contracts/src/config.ts); the
design and trust model are in
[ADR 0008](adr/0008-agentkit-best-identity-kits-and-vault.md).

### Managed OAuth session settings

The optional `CLOUDFLARE_ACCESS_*` API integration lets Dashboard Settings read
and update the grant session duration and access-token lifetime of the Access
application that protects `/mcp`. It is valid only in `cloudflare-access` mode
and is configured on the runner alone:

- `CLOUDFLARE_ACCESS_API_TOKEN_FILE` (preferred) or
  `CLOUDFLARE_ACCESS_API_TOKEN`, a Cloudflare API token scoped to one account
  with **Access: Apps and Policies Write**, or **Read** for read-only;
- `CLOUDFLARE_ACCESS_ACCOUNT_ID` and `CLOUDFLARE_ACCESS_APP_ID`, identifying
  that application;
- `CLOUDFLARE_ACCESS_OAUTH_ACCESS`, `read-write` or `read-only`; and
- `CLOUDFLARE_ACCESS_OAUTH_MAX_GRANT_SECONDS`, which overrides the provider
  maximum offered as **Stay signed in** when a tenant accepts a different
  ceiling. The built-in value is `CLOUDFLARE_DEFAULT_MAX_GRANT_SECONDS` in
  [`apps/runner/src/cloudflare-access-oauth-provider.ts`](../apps/runner/src/cloudflare-access-oauth-provider.ts).

Setting any of these without the token and both identifiers fails runner
startup rather than silently hiding the Dashboard controls. Leaving all unset
keeps the grant managed only in Cloudflare Zero Trust. Production Compose
mounts `/etc/cloud-harness-mcp` read-only at `/run/cloud-harness-secrets` in
the runner, so the maintained token path is
`/run/cloud-harness-secrets/cloudflare-access-api-token`; the API service
explicitly blanks both token variables inherited from the shared environment.
Loading is owned by [`apps/runner/src/config.ts`](../apps/runner/src/config.ts),
shapes and the mode rule by
[`packages/contracts/src/config.ts`](../packages/contracts/src/config.ts), and
the Dashboard bounds by
[`apps/runner/src/oauth-grant-settings-service.ts`](../apps/runner/src/oauth-grant-settings-service.ts).
The safety boundary is in the
[security model](security/authentication.md#inbound-mcp-oauth-session-lifetimes).

Access principals are durable exact `(issuer, subject)` identities. Email and
display name are never an authorization or account-link key. The first Access
cutover can bind one legacy owner only through the complete explicit legacy
mapping in the maintained operator baseline. A later subject rotation requires
an operator-reviewed exact old-to-new mapping in `ACCESS_PRINCIPAL_RELINKS`;
the runner records the mapping transactionally and never guesses from email.
Remove completed mappings only after their applied state and rollback window
have been verified. Apply a relink only during a maintenance window with
dashboard and MCP writes quiesced. The schema and ledger owners are
[`packages/contracts/src/config.ts`](../packages/contracts/src/config.ts) and
[`apps/runner/src/principal-store.ts`](../apps/runner/src/principal-store.ts).

`API_PUBLIC_HOSTS` is the hostname allowlist evaluated for every MCP request.
`API_ALLOWED_ORIGINS` applies when a client sends `Origin`; non-browser clients
may omit it. Include the public hostname and keep loopback entries only when
required for local health or smoke checks.

`REQUEST_TIMEOUT_MS` bounds API-to-runner work and `MAX_BODY_BYTES` bounds JSON
request bodies. If a client tool timeout is increased, the server-side timeout
must still be large enough for the intended operation. Keep it above the
inline wait of `packages_plan` (`PACKAGES_PLAN_INLINE_WAIT_MS` in
[`packages/contracts/src/package-schemas.ts`](../packages/contracts/src/package-schemas.ts)):
a slower plan resolution continues in the runner and is polled through
`packages_status`, but a timeout below the inline wait aborts the call before
the plan or its `resolutionId` comes back.

## Workspace and repository policy

`ALLOWED_GIT_HOSTS` is a host allowlist, not permission to use arbitrary URL
schemes or private addresses. The effective executor network profile resolves in
three tiers, each of which outranks the next:

1. an explicit `workspace_open.networkProfile`;
2. the instance-wide default persisted from the dashboard Settings page
   (`GET`/`POST /api/v1/settings`);
3. `WORKSPACE_NETWORK_PROFILE`, whose shipped and built-in default is
   `dependency-access`.

`dependency-access` is therefore the default posture: it exists so a workspace
can reach the GitHub API and the bundled `gh` CLI, and it permits public DNS and
public TCP 80/443 only, while a Linux host firewall (attested by the runner
before each dependency executor starts) blocks loopback-to-host,
Docker/control-plane, RFC 1918, link-local, and cloud-metadata ranges. It is not
an allowlist or DLP boundary and still permits exfiltration to public endpoints.
Host firewall attestation is a hard prerequisite: provision the firewall with
`deploy/scripts/setup-dependency-firewall.sh` and confirm readiness from the
Settings page before relying on egress. If attestation fails,
`dependency-access` fails closed (`DEPENDENCY_EGRESS_UNAVAILABLE`, HTTP 503) and
is never silently downgraded to `network-none`. `network-none` remains available
as the per-workspace or instance-wide opt-out that blocks all executor egress;
existing deployments that pin `WORKSPACE_NETWORK_PROFILE` keep that value until
the operator changes it in Settings or edits the variable.
`DEPENDENCY_DNS_RESOLVERS`, `DEPENDENCY_BRIDGE_SUBNET`,
`DEPENDENCY_BRIDGE_INTERFACE`, and `DEPENDENCY_NETWORK_NAME` configure the
managed bridge and firewall. The legacy `WORKSPACE_NETWORK_MODE` variable is
rejected at startup. The precedence and fail-closed behavior are owned by
[`apps/runner/src/workspace-service.ts`](../apps/runner/src/workspace-service.ts)
and
[`apps/runner/src/network-profile-manager.ts`](../apps/runner/src/network-profile-manager.ts);
the persisted default and its reset semantics by
[`apps/runner/src/state-store.ts`](../apps/runner/src/state-store.ts) and
[`apps/api/src/dashboard-router.ts`](../apps/api/src/dashboard-router.ts).
Managed agents run on either profile without a separate setting: on a
`dependency-access` workspace the runner installs the npm lockfile through the
same attested path and then runs every agent tool call in a network-disabled
sandbox, so the profile never gives an agent egress
([ADR 0012](adr/0012-two-phase-dependency-bootstrap.md)).
Runner-owned remote Git helpers do not depend on the executor network profile.

`WORKSPACE_WALL_TTL_SECONDS`, `WORKSPACE_MAX_WALL_TTL_SECONDS`,
`WORKSPACE_IDLE_TTL_SECONDS`, `WORKSPACE_RECOVERABLE_GRACE_SECONDS`, and
`REAPER_INTERVAL_SECONDS` define lifecycle timing. The wall TTL is the default
lifetime a workspace receives when `workspace_open` requests none;
`WORKSPACE_MAX_WALL_TTL_SECONDS` is the ceiling a requested `ttlSeconds` is
clamped to. It is unset by default, which makes the ceiling equal the default
lifetime, and the runner refuses to start when it is below the wall TTL (see
[the MCP API](mcp-api.md) for the request and result fields). The effective
ceiling is never below the effective default lifetime: when a Dashboard wall
override is above the environment ceiling, the override wins and every
lifecycle save is refused until the ceiling or the default lifetime is
corrected in the panel. The grace is how long an expired workspace stays
`EXPIRED_RECOVERABLE` before the reaper may close it; `0` closes clean expired
workspaces on the next reaper pass, and auto-close never discards unsaved work
(see [operations](operations.md#expired-workspaces-and-auto-close)).
`MAX_OUTPUT_BYTES` bounds runner/worker results. `MIN_FREE_BYTES` gates new
workspace admission against a host reserve.

**Dashboard lifecycle overrides.** Dashboard → Settings → **Workspace limits &
lifecycle** stores durable, instance-wide overrides for
`MAX_ACTIVE_WORKSPACES_PER_OWNER`, the idle TTL, the wall TTL (default
lifetime), the maximum requestable lifetime, and the recoverable grace, so these can change without a redeploy. Each value resolves
as Dashboard override, then the runner environment variable, then the built-in
default, and the panel shows which source applies. Resetting a field returns it
to the runner value. Override ranges are narrower than some environment ranges
(the idle floor is a minute, and the Dashboard edits whole minutes); the bounds
are owned by
[`packages/contracts/src/workspace-lifecycle.ts`](../packages/contracts/src/workspace-lifecycle.ts)
and the environment schema by
[`packages/contracts/src/config.ts`](../packages/contracts/src/config.ts). The
TTLs and grace are snapshotted onto each workspace at `workspace_open`, so a
change applies only to workspaces opened afterwards; a workspace persisted
before the snapshot existed uses the runner idle TTL and a one-hour grace. The
quota is re-read on every admission and recovery. Writes, validation, and
auditing are owned by
[`apps/runner/src/workspace-service.ts`](../apps/runner/src/workspace-service.ts)
and [`apps/runner/src/state-store.ts`](../apps/runner/src/state-store.ts).

`MAX_ACTIVE_WORKSPACES_PER_OWNER` bounds the concurrent counted workspaces one
principal may hold, unless a Dashboard override replaces it. Counted statuses are `CREATING`, `ACTIVE`, and
`NETWORK_QUARANTINED`; a record in `REAPING` is in flight to teardown and holds no
slot, so destroying a workspace never consumes capacity. The shipped default is `3`
and the accepted range is `1..64`, where `1` restores single-workspace behaviour.
Admission (`workspace_open`) and promotion out of `EXPIRED_RECOVERABLE` are counted
atomically, so the limit holds under concurrent callers. Lowering the limit never
reaps an existing workspace; it only blocks new admission and recovery until the
counted total drops. An implicit target is resolved only when it is unambiguous, so
with more than one counted workspace every operation must pass `workspaceId`.
Each counted workspace retains its own container memory, CPU, and pid bounds, the
per-workspace `MAX_WORKSPACE_BYTES` ceiling, and its own TTL, so host memory must be
sized for this limit times the expected simultaneous builds. Admission and
promotion are owned by [`apps/runner/src/state-store.ts`](../apps/runner/src/state-store.ts)
and [`apps/runner/src/workspace-service.ts`](../apps/runner/src/workspace-service.ts).

**Rollback constraint.** The retired `one_active_workspace_per_owner` unique index
is dropped at runner startup, and a release that predates its retirement re-creates
it during `StateStore` construction. Against a database that holds two or more
counted workspaces for one principal, that statement fails and the older runner
exits during startup. Before deploying a release that predates this change, reduce
each principal to one counted workspace. For the same reason,
`downgradeStateSchemaToV5` is now data-dependent: it reproduces the historical v5
schema including that index, so it fails on a database holding more than one counted
workspace per principal. The retirement and its boot-time drop are owned by
[`apps/runner/src/state-store.ts`](../apps/runner/src/state-store.ts) and
[`apps/runner/src/principal-store.ts`](../apps/runner/src/principal-store.ts).

`MAX_WORKSPACE_BYTES` is a soft ceiling checked after clone, around synchronous
operations, and by the runner reaper. It is not a filesystem quota and cannot
stop a fast-running process between checks. Operate with disk monitoring and a
host reserve; use quota-backed dedicated storage before treating this as an
untrusted service.

`MAX_WORKSPACE_REPOSITORIES` bounds how many repositories one
[multi-repository workspace](mcp-api/workspaces.md#multi-repository-workspaces) may hold.
It may only lower the schema ceiling, and a larger `repositories` set is
refused with `LIMIT_EXCEEDED` before anything is admitted or cloned. The
checkouts share one executor and the single `MAX_WORKSPACE_BYTES` ceiling, so
raise it only with disk headroom. The default and bounds are owned by
[`packages/contracts/src/config.ts`](../packages/contracts/src/config.ts).
There is no Dashboard override.

`JOBS_ROOT` contains ephemeral workspace directories. `STATE_DB` points to
SQLite control metadata. `ARTIFACT_ROOT` contains retained, bounded dashboard
snapshots and spooled task outputs; it must use runner-confined durable storage
distinct from the TTL-bound jobs root. Quotas and retention are defined by
`MAX_ARTIFACT_BYTES` (default 16 MiB), `MAX_PRINCIPAL_ARTIFACT_BYTES` (default 128 MiB),
and `ARTIFACT_RETENTION_SECONDS` (default 86,400 seconds / 24 hours), validated
by the configuration schema and enforced by
[`apps/runner/src/artifact-store.ts`](../apps/runner/src/artifact-store.ts).

`REPO_CACHE_ROOT` (mapped via `HOST_REPO_CACHE_ROOT` in Compose) configures the
runner storage path for bare Git repository caches (`/var/lib/cloud-harness/cache/repos`).
`ENABLE_REPO_CACHE` (default `false`) toggles owner-scoped bare cloning; when
enabled, initial clones reference local Git object storage via `git clone --reference-if-able <cache> --dissociate`
while keeping writable checkouts strictly isolated.

`EXECUTOR_IMAGE` is chosen by the trusted operator; callers cannot select an
image.

The shipped executor includes the AgentKit `ak` CLI independently of mounted
kit skills. [`docker/executor.Dockerfile`](../docker/executor.Dockerfile) owns
the exact beta version and Linux architecture-specific archive checksums; builds
fail if the artifact changes. The CLI is proprietary and retains its licence
under `/usr/local/share/licenses/agentkit/`; operators need an AgentKit licence
or permission to use it. No AgentKit login, kit installation, or provisioning
credential is baked into the image. Upgrade the image through the normal release
path and open a new workspace to receive the binary; existing containers retain
their image. Custom images and local stdio mode must provide their own CLI.

`TOOLKIT_CACHE_ROOT` configures the runner's content-addressed storage volume for pre-cached agent toolkits (`/var/lib/cloud-harness/cache/toolkits`), and `TOOLKIT_NETWORK_POLICY` (`cache-only` vs `runner-fetch`) controls whether uncached toolkits can be fetched dynamically at workspace open.

Skill registry imports follow the same policy. With `cache-only` an uncached `skills.sh` or `SkillX` import fails closed with `NOT_FOUND` and import guidance instead of opening a network channel; importing a new registry skill therefore requires `runner-fetch`. When fetching is enabled, acquisition runs in the runner provisioning containers behind `provisioning-proxy`, whose `ALLOWED_HOSTS` allowlist is the only egress authority: `skills.sh` references resolve to GitHub repositories and need no additional host, while `SkillX` imports call `skillx.sh`, which is on that allowlist.

## Operator-provided skills (`built-in` tier)

`BUILTIN_SKILLS_ROOT` names an absolute **host** directory that is mounted
read-only into every executor at `/opt/cloud-harness/skills`, the worker's
highest-precedence skills tier. It is the operator's own channel for skill
content that should be available to every workspace on the instance without a
toolkit selection — including licensed vendor content an operator hosts on their
own machine instead of consuming a signed registry package.

- Lay content out as `/opt/cloud-harness/skills/<skill-name>/SKILL.md` (plus any
  `references/` or `scripts/`). `skills_list` reports each one as `built-in`
  with trust `trusted-control-plane`.
- The harness never writes to this directory, and the mount is read-only in the
  executor, so the runner rebuilds nothing and the content is not copied into
  the toolkit cache.
- Leave it unset to keep the tier empty (the default). The runner mounts nothing
  in that case, so an unconfigured instance cannot expose an unowned path.
- Compose passes the runner environment file through unchanged, so setting the
  variable in `/etc/cloud-harness-mcp/runtime.env` (or `.env`) is enough; no
  Compose change is required. `deploy/scripts/bootstrap-vps.sh` creates
  `/var/lib/cloud-harness/skills` on first install.
- The runner rescans the same `BUILTIN_SKILLS_ROOT` directory when it builds the
  context manifest, so the partition the executor sees and the partition the
  runner attributes as `built-in` are identical. This is the only name that
  selects the tier: the executor worker, the local stdio backend, and the
  provenance classifier all read it. In the executor the name is normally unset,
  so the worker resolves the fixed `/opt/cloud-harness/skills` mount target; in
  local stdio mode, which has no executor mount, the name falls back to the same
  literal. The mount target stays authoritative on the executor side.
- `BUILTIN_SKILLS_ROOT` is a reserved name. A caller can never supply it as a
  workspace secret or environment value, so a workspace cannot shadow the
  operator's catalog. A principal that already holds a stored record with that
  name fails closed with `INVALID_INPUT` (HTTP 400) at `workspace_open` and
  `workspace_recover`; failing closed is deliberate, because silently ignoring a
  name that selects the trusted tier would hide a shadowing attempt. The operator
  removes the record with `secret_delete` or `global_secret_delete`, which stay
  shape-validated only, since deletion cannot inject a value.
- **Migration.** The former `CH_BUILTIN_SKILLS_ROOT` override is no longer read.
  It was honoured from a custom `EXECUTOR_IMAGE` `ENV` and from the local stdio
  process environment. Rename that variable to `BUILTIN_SKILLS_ROOT`, or move the
  catalog to the fixed mount target.
- **Upgrading with live workspaces.** Deleting the record does not change a
  container that already exists, because the executor environment is written when
  the container is created. A workspace created before this release can therefore
  keep a caller-supplied `BUILTIN_SKILLS_ROOT` inside its running container, and
  the worker reads it for `skills_list` and `skills_read` until that container is
  closed, rebuilt, or reaped; the `workspace_context` manifest still re-attributes
  every worker item as `repository`. Close or let pre-upgrade workspaces expire
  before relying on the tier being operator-only.

## Licensed AgentKit kits

The `agentkit` toolkit kind mounts licensed AgentKit kit skills (for example
`engineer`) into a workspace. It is the only toolkit kind that reads a paid,
registry-published artifact, so it needs three settings before it is available:

- `AGENTKIT_REGISTRY_URL` — registry origin, `https://agentkit.best` by default.
- `AGENTKIT_REGISTRY_CREDENTIAL_SECRET` — name of the principal's global secret
  holding the licence token (`AGENTKIT_REGISTRY_TOKEN` by default). The token is
  the operator's `ak_dev_`/`ak_cli_` registry credential and **must** be created
  with `purpose: provisioning`; a `runtime`-purpose token is refused, because
  runtime secrets are injected into executor environments. The runner never
  accepts a credential from a tool argument, and a caller without a
  provisioning-purpose secret gets a fail-closed `INVALID_INPUT` naming it.
- `AGENTKIT_REGISTRY_KEY_ID` and `AGENTKIT_REGISTRY_PUBLIC_KEY` — the pinned
  Ed25519 signing key (PEM or base64 SPKI DER). Both are required: the runner
  refuses a manifest whose `keyId` or signature does not match, so a
  misconfigured or downgraded instance cannot mount unverified vendor content.

Resolution and verification are owned by
[`apps/runner/src/agentkit-registry.ts`](../apps/runner/src/agentkit-registry.ts)
and [`apps/runner/src/adapters/agentkit-adapter.ts`](../apps/runner/src/adapters/agentkit-adapter.ts):
the runner resolves `GET /api/agentkit/kits/{kitId}/resolve?runtime=cloud-harness`
with the stored credential, verifies the Ed25519 manifest signature, downloads
the pre-signed artifact, verifies its SHA-256 against the signed manifest, and
extracts it inside a network-disabled helper container. The runner contacts the
registry directly (like its GitHub API calls); helper containers used for
inspection and extraction run with `--network none`. Only the small signed
manifest is fetched through the network on a cache hit — the package itself is
served from the toolkit CAS identified by its artifact digest.

`ENABLE_KIT_LOCK_INSTALL` (default `false`) lets `workspace_open` accept
`kitLocks` and expand an `agentkit.skill-lock/v1` lock into pinned `agentkit`
selections. It adds no credential or registry path of its own: the kits still
need the settings above. The mapping rules are owned by
[`apps/runner/src/kit-lock-planner.ts`](../apps/runner/src/kit-lock-planner.ts),
and the design is recorded in
[ADR 0008](adr/0008-agentkit-best-identity-kits-and-vault.md).

## Dashboard secrets

Dashboard secret values are write-only. The browser receives reference
metadata, readiness, and generations, never a submitted value or ciphertext.
Encryption uses the versioned runner-held keyring selected through
`SECRET_KEYRING_FILE`; the API explicitly clears keyring settings inherited
from the shared environment. The maintained file location is under the
runner-only `/run/cloud-harness-secrets` mount. Key shape and loading are owned
by [`packages/contracts/src/config.ts`](../packages/contracts/src/config.ts)
and [`apps/runner/src/config.ts`](../apps/runner/src/config.ts).

Keep old decrypt keys while their versions exist and through the rollback
window. Rotate by adding a new active version, restarting with the complete
keyring, quiescing writes, and invoking the runner re-encryption entry point
via `npm run secrets:rekey -w @cloud-harness/runner` as documented in the
[operations guide](operations.md#secret-key-rotation). Missing or invalid key
material disables secret-dependent operations without exposing key details;
non-secret dashboard reads remain available.

Secrets support a `purpose` attribute (`runtime` vs `provisioning`). `runtime` secrets are injected into executor container environments; `provisioning` secrets are excluded from runtime container injection.

Dashboard-managed MCP API keys use a different write-only contract from
encrypted environment secrets. The runner stores only a SHA-256 digest and
safe metadata (with configurable lifetime up to 3,650 days, approximately 10 years); the complete random key crosses the authenticated, CSRF-
protected Dashboard response exactly once. Lifecycle limits and response
schemas are owned by
[`packages/contracts/src/api-key-api.ts`](../packages/contracts/src/api-key-api.ts)
and [`apps/runner/src/api-key-store.ts`](../apps/runner/src/api-key-store.ts).

## Dashboard Terminal

The Dashboard Terminal runs a real PTY inside the owned workspace executor. PTYs
live in runner memory, are never resumed after a runner restart, and end with
their workspace. A running terminal's reads and input refresh the workspace's
idle lease (`WORKSPACE_IDLE_TTL_SECONDS`) at most every 30 s, but never past its
wall-clock cap (`WORKSPACE_WALL_TTL_SECONDS`). The runner reaches the Docker
Engine API over its unix socket for this, so a non-unix `DOCKER_HOST` makes
terminals unavailable. Exact ranges are owned by
[`packages/contracts/src/config.ts`](../packages/contracts/src/config.ts); the
lifecycle by [`apps/runner/src/operation-manager.ts`](../apps/runner/src/operation-manager.ts).

| Variable | Default | Decision |
|---|---|---|
| `TERMINAL_MAX_PER_WORKSPACE` | `4` | Bounds live PTYs per workspace; another open is refused with `LIMIT_EXCEEDED` (429). |
| `TERMINAL_RETAINED_BYTES` | `1048576` | Raw output kept per terminal for reconnecting readers; older bytes are reported as `missedBytes`. |
| `TERMINAL_IDLE_TIMEOUT_MS` | `900000` | Input, resize, and reads reset it; expiry ends the terminal as `timed_out`. |
| `TERMINAL_MAX_LIFETIME_MS` | `28800000` | Absolute lifetime regardless of activity. |

## Managed toolbox

The toolbox is the `bash` tool's `toolbox` target: each command runs in a
disposable container from `EXECUTOR_IMAGE` with the executor hardening, no
network, and no workspace checkout. The boundary and rollout order are recorded
in [ADR 0003](adr/0003-terminal-bash-and-managed-toolbox.md); the container
arguments are owned by [`apps/runner/src/toolbox-runner.ts`](../apps/runner/src/toolbox-runner.ts).

| Variable | Default | Decision |
|---|---|---|
| `PACKAGES_ENABLED` | `false` | Runner flag. Only `true` enables the toolbox target; otherwise it is refused with `FORBIDDEN` (403) before any container starts. The `workspace` target is unaffected. |
| `TOOLBOX_MAX_CONCURRENT` | `2` | Runner cap on toolbox containers running at once, sync and async together. Each holds the executor's 1 GiB memory, 1 CPU, and 256-pid bounds, so size it with `MAX_ACTIVE_WORKSPACES_PER_OWNER` against host memory. A call beyond it is refused with `LIMIT_EXCEEDED` (429, retryable). |

Managed packages are immutable releases that the runner builds below
`PACKAGES_ROOT` and binds per owner or per workspace. Their input and result
schemas are owned by
[`packages/contracts/src/package-schemas.ts`](../packages/contracts/src/package-schemas.ts),
the bounds by `RunnerConfigSchema` in
[`packages/contracts/src/config.ts`](../packages/contracts/src/config.ts), and
the durable plan, apply, release, and binding records by
[`apps/runner/src/package-store.ts`](../apps/runner/src/package-store.ts).
Every variable below is runner-only and inert while `PACKAGES_ENABLED` is not
`true`.

| Variable | Default | Decision |
|---|---|---|
| `PACKAGES_ROOT` | `/var/lib/cloud-harness/packages` | Absolute release store, mounted only into the runner. Compose mounts `HOST_PACKAGES_ROOT` at the same path, so the two must be equal; production keeps the default because Compose interpolation does not read `runtime.env`. Backup and retention are in [operations](operations.md#managed-package-releases). |
| `PACKAGES_ECOSYSTEMS` | `npm,uv` | Comma-separated subset of the buildable ecosystems. A plan for another ecosystem is refused. |
| `PACKAGES_APPROVAL_MODE` | `required` | `required` holds each plan for an owner decision in the dashboard before apply. Owner-bearer auth has no dashboard approver, so planning still works but apply is refused with `FORBIDDEN` and the runner logs one startup warning; `none` records plans as approved by policy instead. |
| `PACKAGES_NPM_LIFECYCLE_SCRIPTS` | `deny` | `allow` lets an npm plan that explicitly requests lifecycle scripts run them during the build; otherwise installs ignore them. |
| `PACKAGES_MAX_RELEASE_BYTES` | `536870912` | Per-release size cap, 16 MiB to 4 GiB, and never above the owner cap. |
| `PACKAGES_MAX_OWNER_BYTES` | `4294967296` | Per-owner cap on retained releases plus in-flight builds, 64 MiB to 64 GiB. Exceeding it is refused with `LIMIT_EXCEEDED`. |
| `PACKAGES_MAX_BINDINGS` | `32` | Per-owner binding count, 1 to 256. |
| `PACKAGES_BUILD_TIMEOUT_MS` | `600000` | Build deadline, 60000 to 1800000 ms. |

Registry egress for builds is not a runner variable. The provisioning proxy's
default allow-list contains no package registry; the owner opts registries in
through `PACKAGES_PROXY_HOSTS` in the proxy-only
`/etc/cloud-harness-mcp/provisioning-proxy.env`, as described in
[operations](operations.md#package-registry-egress). The proxy is shared with
toolkit helpers, so its Compose-set `ALLOWED_HOSTS` reach builders as well.

## MCP gateway

The `/mcp-gateway` composition root adds nine settings. Their exact defaults,
ranges, and code owners remain
[`packages/contracts/src/config.ts`](../packages/contracts/src/config.ts) and
[`apps/api/src/config.ts`](../apps/api/src/config.ts); the generated
[environment-variable reference](../docs-site/reference/environment-variables.md)
and [`.env.example`](../.env.example) carry the current values.

| Variable | Default | Decision |
|---|---|---|
| `MCP_GATEWAY_TIMEOUT_MS` | `30000` | Bounds one downstream connect or call. |
| `MCP_GATEWAY_MAX_RESPONSE_BYTES` | `262144` | Caps a downstream response body before it is parsed. |
| `MCP_GATEWAY_MAX_TOOLS_PER_SERVER` | `500` | Caps cached tool metadata per server. |
| `MCP_GATEWAY_MAX_SCHEMA_BYTES` | `65536` | An oversized upstream schema is cached as `unavailable`, never truncated. |
| `MCP_GATEWAY_MAX_CATALOG_BYTES` | `2097152` | Bounds the whole per-principal catalog. |
| `MCP_GATEWAY_MAX_TRACE_ROWS` | `20000` | Retention cap for gateway traces. |
| `MCP_GATEWAY_MAX_CONNECTIONS` | `32` | Bounds the per-process connection cache with LRU eviction. |
| `MCP_GATEWAY_ALLOW_PRIVATE_ENDPOINTS` | `false` | Permits loopback, private, and link-local MCP endpoints. |
| `MCP_GATEWAY_ALLOW_INSECURE_HTTP` | `false` | Permits cleartext HTTP MCP endpoints. |

Both opt-ins are default-off and gate separate hazards. A private endpoint
requires `MCP_GATEWAY_ALLOW_PRIVATE_ENDPOINTS=true`; a cleartext `http` endpoint
requires **both** that opt-in and `MCP_GATEWAY_ALLOW_INSECURE_HTTP=true`.
Validation refuses `MCP_GATEWAY_ALLOW_INSECURE_HTTP=true` on its own. In
`cloudflare-access` mode both opt-ins are refused outright, so the only
permitted endpoints there are public https URLs. The endpoint policy itself is
owned by [`apps/api/src/mcp-gateway/url-policy.ts`](../apps/api/src/mcp-gateway/url-policy.ts),
and the gateway boundary is described in the [MCP gateway](mcp-gateway.md).

### Downstream MCP OAuth

Two optional API settings enable the **outbound** OAuth client that lets the
gateway connect to OAuth-protected downstream MCP servers. They do not
configure the inbound Cloudflare Access Managed OAuth lane. Both are unset by
default; their accepted shapes are owned by `ApiConfigSchema` in
[`packages/contracts/src/config.ts`](../packages/contracts/src/config.ts), and
[`.env.example`](../.env.example) carries commented examples.

- `MCP_DOWNSTREAM_OAUTH_REDIRECT_URL` is the browser callback that
  authorization servers redirect to: the public dashboard origin followed by
  exactly `/dashboard/mcp-oauth/callback`, over https (plain http is accepted
  only for a loopback host during local development), with no query or
  fragment. While it is unset, servers can still be saved with an `oauth`
  configuration, but Connect returns `unavailable` and OAuth servers cannot be
  authorized. Set it to the hostname operators actually use for the dashboard,
  because the callback must arrive with that browser's Access session.
- `MCP_DOWNSTREAM_OAUTH_CLIENT_METADATA_URL` is optional: a public https URL
  with a non-root path that serves this deployment's OAuth Client ID Metadata
  Document. When set and the authorization server advertises support, the URL
  itself is used as the `client_id`, so no registration is created at the
  authorization server. Without it, dynamic client registration or a manually
  entered client ID is used. Cloud Harness does not serve this document; host
  it separately, with a `client_id` equal to its own URL and `redirect_uris`
containing the redirect URL above.

Both are read only by the API container through the runtime environment file.
The deployment steps are in
[deployment](deployment.md#downstream-mcp-oauth-redirect).

## ChatGPT-plan prototype

`CHATGPT_OAUTH_ENABLED` and `CHATGPT_OAUTH_DEPLOYMENT` gate the experimental
`cloud-harness chatgpt` command. Both are off by default, no deployment profile sets
them, and hosted instances are refused. The rules are owned by
[`eligibility.ts`](../apps/runner/src/chatgpt-oauth/eligibility.ts), the reasons by
[ADR 0018](adr/0018-chatgpt-plan-oauth-prototype.md), and the steps by the
[user guide](../docs-site/reference/model-providers.md#chatgpt-plan-sign-in).

## Model gateway provider overrides

`MODEL_GATEWAY_SESSION_HEADER` names one optional upstream header that the model
gateway fills with the calling agent id, for OpenAI-compatible providers that
ask for or require a conversation identifier. It is unset by default, so no
header is invented for other providers. The gateway always identifies itself
through `user-agent: cloud-harness-model-gateway`. The accepted shape and the
reserved names the override may not collide with are owned by
[`apps/model-gateway/src/config.ts`](../apps/model-gateway/src/config.ts), and
production Compose forwards the setting into the gateway container.

A registry provider that asks for such a header names it in the provider
registry
([`packages/contracts/src/model-provider-registry.ts`](../packages/contracts/src/model-provider-registry.ts)),
for example `x-opencode-session` for OpenCode Go. The runner exports it with the
credential in the gateway snapshot, and the gateway applies the same name
validation and rejects the whole snapshot if it fails. The gateway sends the
provider's own header when it has one and falls back to
`MODEL_GATEWAY_SESSION_HEADER` otherwise; the value is always the agent id. So
the variable is needed only for a Custom route to a provider that asks for a
session header, and setting it never changes the header OpenCode Go receives.

## Model gateway pre-commit failover

`MODEL_GATEWAY_PRECOMMIT_FAILOVER_ENABLED` (default `false`) is the owner
opt-in for [ADR 0016](adr/0016-runtime-accounts-and-quota-aware-admission.md)
section 6. On, a lease may name ordered failover profiles, and a request that
the provider refused with 401, 429 or a 5xx before any byte reached the agent
moves to the next one; after the first committed byte nothing is retried. Off,
a lease naming failover profiles is refused and every request makes one
upstream attempt. The candidate rules, the attempt cap and the statuses are
owned by
[`apps/model-gateway/src/lease-registry.ts`](../apps/model-gateway/src/lease-registry.ts)
and [`apps/model-gateway/src/gateway.ts`](../apps/model-gateway/src/gateway.ts).
The runner issues no failover profiles yet: no model profile binds a pool, and
the gateway cannot pay with another account's credential until
[#868](https://github.com/bestagentkits/cloud-harness-mcp/issues/868). So
turning the flag on changes no request today. Production Compose forwards it
into the gateway container, which reads it at start.

## Optional GitHub App repository access

The same GitHub App settings also govern authenticated fetch, pull, and push.

GitHub login through Access establishes identity only. Repository permission is
a separate GitHub App boundary verified and stored per principal by
[`apps/runner/src/github-binding-service.ts`](../apps/runner/src/github-binding-service.ts).
In `owner-bearer` mode the App configuration includes the fixed installation
ID. In `cloudflare-access` and `oidc` modes it instead includes the App slug
and the App's OAuth client ID and secret (`GITHUB_APP_CLIENT_ID`,
`GITHUB_APP_CLIENT_SECRET[_FILE]`, runner-only), and each principal binds an
installation only after a GitHub user authorization proves its GitHub user
owns the account or is an organization owner
([dashboard binding](github-app-private-repositories.md#dashboard-binding-access-mode)).
No global installation is required. The configuration schema rejects partial
or mode-incompatible combinations, including a client ID without its secret.

The same client ID and secret also power the member's own GitHub user
authorization (Dashboard → Integrations → GitHub → GitHub user), which needs no
further App setting: the runner requests `offline_access` per authorization to
receive an expiring token with a refresh token. Storing that token requires the
runner-only `SECRET_KEYRING_FILE` keyring; without it Connect reports
`UNAVAILABLE`. See the
[security model](security/executor-and-repositories.md#github-user-authorization-member-access).

Prefer the file form. Production Compose mounts the root-owned
`/etc/cloud-harness-mcp` directory read-only at `/run/cloud-harness-secrets`
in the runner, so the maintained key path is
`/run/cloud-harness-secrets/github-app-private-key.pem`. The API explicitly
clears all GitHub App variables inherited from the common environment file.
These credentials belong to the trusted runner only. They are used to mint
short-lived repository-scoped tokens for clone, fetch, pull, and push and must
never be added to the executor environment. Public clone/fetch/pull do not need
an App token. A private repository needs Contents read permission for
clone/fetch/pull; push always requires a configured installation with Contents
read and write permission.

Private repository access is optional. Do not report it as live-verified until
an owner has supplied valid credentials and completed a sanitized clone and
transfer leak check. The broker and transfer boundary are described in
[`mcp-api.md`](mcp-api/workspaces.md#repository-opening-policy). Follow the
[GitHub App setup guide](github-app-private-repositories.md) to create the App,
grant least-privilege repository access, install the key, and verify the
integration.

## Local multi-workspace registry

`--workspace-config` reads an operator-owned, versioned YAML or JSON file that
names each local root, optional per-root Git network/push overrides of the CLI
flags, and optional local HTTP bind settings. It is parsed strictly (unknown
fields, duplicate keys, and aliases are errors) and every root is validated at
startup, because a typo must stop the server rather than silently expose or
drop a directory. Registration is file-only by design: no tool can change the
set of roots. Local HTTP mode reads its bearer token from `MCP_BEARER_TOKEN` or
`MCP_BEARER_TOKEN_FILE`, like the remote API, but uses none of the Compose or
runner settings in this document.

The schema and defaults are owned by
[`apps/api/src/local/local-workspace-registry.ts`](../apps/api/src/local/local-workspace-registry.ts);
the token rule by
[`apps/api/src/local/local-http-server.ts`](../apps/api/src/local/local-http-server.ts);
flag parsing by [`apps/api/src/cli-options.ts`](../apps/api/src/cli-options.ts).
An example file is in the
[user guide](../docs-site/connect.md#several-local-workspaces-from-one-server).

## Decision Plane

| Variable | Default | Decision |
|---|---|---|
| `DECISION_PLANE_PURPOSES` | empty (off) | Runner flag. A comma-separated subset of `mcp-routing`, `failure-classification`, `execution-risk`, `context-selection`, `supervision`, `test-selection` and `failure-diagnosis`. A listed purpose is evaluated only for owners who stored a TypeSafe integration key. Any other value fails startup. |
| `TYPESAFE_EGRESS` | `on` | Runner flag. `off` stops every TypeSafe call, both skill suggestions and the Decision Plane, even for owners with a stored key. `typesafe_status` then reports `enabled: false`. |

`mcp-routing` reranks MCP gateway `search` results. `failure-classification`
adds an advisory `data.diagnosis` to GitHub actions that end in the generic
`GITHUB_ACTION_FAILED`. `failure-diagnosis`, a separate opt-in, adds the same
advisory `data.diagnosis` to synchronous `exec_run` and `bash` workspace
commands whose exit status is a generic non-zero one (`EXEC_NONZERO_EXIT`) and
to `agent_result` for an `UNCLASSIFIED` terminal reason; it sends the redacted
tail of the command output or the agent's terminal reason. Such a failed command
waits for at most one bounded provider call before it returns, and skips the
diagnosis when less than that call plus five seconds is left of the API's
request timeout. Both fall back to the deterministic result on any error.
Routine non-zero exits are common, so `failure-diagnosis` spends the shared
per-owner Decision Plane call budget that every other purpose draws from too.
`supervision` asks, in the background, for an advisory `continue`, `steer` or
`cancel` suggestion when an agent run shows a stall pattern, and shows it in
`agent_status.supervision.advice`; nothing acts on it, and the stuck-loop
thresholds below are unaffected. `test-selection` ranks caller-named tests
against a diff through the runner internal operation `decision_select_tests`,
which no shipped path calls yet; it sends at most 40 test names (each cut to
120 bytes, each sent once) and keeps changed paths and hunks within 3,800
bytes, so the largest request stays under the provider's 16,384-byte body
limit.
`execution-risk` lets the agent policy gate ask Jev about an action whose effect
is `advisor_or_approval`. It also needs the owner to enable the advisor in the
global agent policy (see [Agent execution policies](security/agent-policies.md#agent-execution-policies));
its threshold, confidence floor and fallback live in that policy, not here. Any
failure falls back to approval, or to deny when the policy says so. The coding
broker (`AGENT_CODING_ENABLED`) consults the advisor when a coding run executes
an `advisor_or_approval` action that passed every deterministic check, so with
all three opt-ins each such action sends TypeSafe one redacted, runner-computed
summary. Its fields are listed under
[what leaves the runner](security/agent-policies.md#decision-plane) and built by
[`apps/runner/src/decision-plane/execution-risk-advisor.ts`](../apps/runner/src/decision-plane/execution-risk-advisor.ts);
paths, arguments, branch and repository names, and agent or issue text are not
sent, and the command digest is an unsalted truncated SHA-256, so a guessed
low-entropy command can be confirmed against it.
`context-selection` ranks a bounded list of candidate context items (such as
project knowledge notes) against a task before the caller applies its own byte
or count bound. It only reorders what the caller offered, and any failure keeps
the caller's deterministic order. It ranks at most 24 candidates and sends
each candidate text once, cut to 300 bytes, with the task cut to 2,000 bytes,
so the largest request stays under the provider's 16,384-byte body limit. The
`autonomous` profile does not enable it. Its caller is the
[project knowledge block](mcp-api/workspaces.md#project-knowledge-at-admission), which it
ranks against the agent's task when the newest-first block does not fit
whole. Its calls count against the shared per-owner Decision Plane rate limit
(120 a minute across all purposes); a limited call keeps the caller's order.
It is built by
[`apps/runner/src/decision-plane/context-selector.ts`](../apps/runner/src/decision-plane/context-selector.ts).
Before rolling back to a release that predates `execution-risk`,
`context-selection`, `supervision`, `test-selection` or `failure-diagnosis`,
remove that purpose from `DECISION_PLANE_PURPOSES`: older runners reject the
value and fail startup.
The purpose list is owned by
[`packages/contracts/src/decision-plane.ts`](../packages/contracts/src/decision-plane.ts),
the call bounds by
[`apps/runner/src/decision-plane/decision-plane.ts`](../apps/runner/src/decision-plane/decision-plane.ts),
and the rationale by [ADR 0004](adr/0004-decision-plane.md). Live counters are
at `GET /api/v1/decision-plane/status`.

## Agent runtime limits and retention

Subagents (`agent_spawn` and the other `agent_*` tools) are configured on the
runner. Compose sets `AGENT_IMAGE`, `AGENT_GATEWAY_URL` and `AGENT_PROFILES_FILE`
for it, with the profile file mounted from `AGENT_PROFILES_HOST_FILE`. Outside
Compose, setting any variable in this section turns the agent configuration on,
so the image, the gateway URL and exactly one of `AGENT_PROFILES_JSON` or
`AGENT_PROFILES_FILE` must be set too, or the runner refuses to start.

| Variable | Default | Decision |
|---|---|---|
| `AGENT_GLOBAL_ACTIVE`, `AGENT_PRINCIPAL_ACTIVE`, `AGENT_WORKSPACE_ACTIVE`, `AGENT_PARENT_ACTIVE` | see schema | Active agents at once per scope. Must satisfy parent ≤ workspace ≤ principal ≤ global. |
| `AGENT_WORKSPACE_LIFETIME_RECORDS` | see schema | Spawn and message records one workspace may create over its life. Idempotency records are never evicted to admit new work, so a full workspace refuses further spawns and messages with `LIMIT_EXCEEDED`. |
| `AGENT_MIN_TTL_SECONDS`, `AGENT_MAX_TTL_SECONDS` | see schema | Range of TTLs a spawn may request; the minimum cannot exceed the maximum. |
| `AGENT_MAX_PROMPT_BYTES`, `AGENT_MAX_MESSAGE_BYTES`, `AGENT_MAX_OUTPUT_BYTES` | see schema | Largest prompt, message body and per-agent output budget a request may carry. |
| `AGENT_MAX_LOG_BYTES`, `AGENT_MAX_LOG_EVENTS`, `AGENT_MAX_LOG_EVENT_BYTES` | see schema | Log kept per agent; the oldest events are dropped first, and an `agent_logs` cursor older than the retained base reports `truncated`. |
| `AGENT_GLOBAL_RETAINED_ROWS`, `AGENT_PRINCIPAL_RETAINED_ROWS`, `AGENT_WORKSPACE_RETAINED_ROWS` | see schema | Rows kept per scope. Agent records plus compacted tombstones count toward spawn admission, and log events toward the log cap. Must satisfy workspace ≤ principal ≤ global. |
| `AGENT_GLOBAL_RETAINED_BYTES`, `AGENT_PRINCIPAL_RETAINED_BYTES`, `AGENT_WORKSPACE_RETAINED_BYTES` | see schema | Log bytes kept per scope; a full scope trims the oldest log of the agent being written. Must satisfy workspace ≤ principal ≤ global. |
| `AGENT_CANCELLATION_GRACE_MS` | see schema | Grace between TERM and KILL when an agent container is stopped. |
| `AGENT_CLEANUP_RETRY_LIMIT`, `AGENT_CLEANUP_RETRY_MAX_DELAY_MS` | see schema | Attempts with exponential backoff, and the longest backoff, for a failed agent container cleanup. After the limit, cleanup keeps retrying every `AGENT_CLEANUP_RETRY_MAX_DELAY_MS`. An agent stays `CANCELLING` until its cleanup succeeds. |
| `AGENT_RETENTION_SECONDS` | 7 days | How long a closed workspace keeps full agent records (logs, messages, usage) after its last agent ended. Then the runner compacts them to tombstones. Cannot exceed `AGENT_LOOKUP_HORIZON_SECONDS`. |
| `AGENT_LOOKUP_HORIZON_SECONDS` | 30 days | How long after an agent ended its tombstone still answers `agent_status` with `compacted: true`. Then the tombstone is purged. The expiry is stored when the tombstone is written, so a new value applies only to workspaces compacted afterwards. |

Code defaults and ranges are owned by `RunnerAgentLimitsSchema` in
[`packages/contracts/src/config.ts`](../packages/contracts/src/config.ts); admission,
compaction and purge are owned by
[`apps/runner/src/agent-state-repository.ts`](../apps/runner/src/agent-state-repository.ts).
The runner compacts and purges at startup and on every reaper pass. Compaction
needs a closed workspace with no nonterminal agent, so open workspaces and agents
still `CANCELLING` are never compacted; the purge needs only a closed workspace.
Compaction and the tombstone purge are the only paths that delete agent rows. A
rollback or schema downgrade that needs agent state gone has to wait for these
horizons. A shorter `AGENT_RETENTION_SECONDS` and a runner restart compact older
closed workspaces sooner, because retention is evaluated on each pass, but
tombstones already written keep the expiry they were written with.

## Agent traces

| Variable | Default | Decision |
|---|---|---|
| `AGENT_TRACES_ENABLED` | off | Runner only. Records one durable trace per coding-agent run and enables the four `agent_trace*` tools and the Dashboard Traces page. Off, the tools answer `FEATURE_DISABLED` and the page stays hidden. |
| `AGENT_TRACE_RETENTION_DAYS` | see schema | How long a finished trace is kept, counted from its latest span, before the hourly purge removes it. A trace whose automation workflow has not ended, for example one waiting for an approval, is kept and stays readable regardless. |
| `AGENT_TRACE_MAX_SPANS` | see schema | Spans kept per trace; later spans are dropped behind one truncation marker. |
| `AGENT_TRACE_MAX_PER_PRINCIPAL` | see schema | Traces kept per principal; the oldest finished traces are evicted first, never one whose automation workflow has not ended. |
| `AGENT_TRACE_PREVIEW_BYTES` | `0` | Bytes of redacted tool-input preview per tool span. `0` stores digests only; raise it only when a bounded, redacted preview is worth the extra stored data. |

Code defaults and ranges are owned by
[`packages/contracts/src/config.ts`](../packages/contracts/src/config.ts). Traces
live in the runner's state database; turning the flag off stops recording and
reading, while the hourly purge keeps removing traces past retention, so the
retention period holds with the flag off.
What a trace may contain is described in
[security model](security/tools-secrets-and-storage.md#agent-traces).

## Notifications

| Variable | Default | Decision |
|---|---|---|
| `NOTIFICATIONS_ENABLED` | off | Runner only. Writes a notification to the owner's inbox on terminal automation runs and top-level agents and, with `AGENT_APPROVALS_ENABLED`, when a coding run starts waiting for an approval (`workflow.waiting_for_human`) and when that approval is decided or expires (`approval.decided`). Delivers it to the channels the owner's preferences allow (the `cloudharness.notification.created` MCP event and the GitHub comment mirror), and shows the Dashboard Inbox. Off, nothing is written or sent, the inbox list and preference routes answer `FEATURE_DISABLED`, and the Inbox entry stays hidden. |

Notifications live in the runner's state database. Turning the flag off is the
rollback: emission and delivery stop at once, while the retention purge keeps
removing old notifications. Retention, the per-principal cap, and the retry
schedule are owned by
[`apps/runner/src/notifications/`](../apps/runner/src/notifications/); the
behaviour is described in [MCP API](mcp-api/approvals-events-and-automations.md#notification-inbox).

## Webhook automations

| Variable | Default | Decision |
|---|---|---|
| `AUTOMATIONS_ENABLED` | off | Read by both services. On the API it mounts the public webhook route for every provider and lets the `automation_*` MCP tools reach the runner (they stay listed and answer `UNAVAILABLE` while it is off); on the runner it admits deliveries, workflows, and Dashboard and MCP management. Set the same value for both. The shared environment file does this; a mismatch leaves the route answering `503` (API on, runner off) or absent (API off). |
| `AUTOMATIONS_MAX_CONCURRENT_WORKFLOWS` | see schema | Runner only. Instance-wide ceiling on automation workflows holding a workspace at once, above each rule's own `maxConcurrent`. Workflows over the ceiling wait queued and expire if they cannot start in time. |

The feature also needs the runner secret keyring, because connection secrets
and Linear or Jira outbound credentials are sealed with it. The GitHub App slug, when configured, is how the runner
recognizes and ignores the harness's own comments. Code defaults and ranges are
owned by
[`packages/contracts/src/config.ts`](../packages/contracts/src/config.ts);
per-rule limits, budgets, and retention by
[`packages/contracts/src/automations-api.ts`](../packages/contracts/src/automations-api.ts).
The public route needs the managed nginx location and, in Access mode, an
Access bypass for that path only; see
[deployment](deployment.md#webhook-automations-rollout).

## Agent policies

| Variable | Default | Decision |
|---|---|---|
| `AGENT_POLICIES_ENABLED` | off | Runner only. Turns on the owner's execution policies for coding agents: the Dashboard editor, simulation, history and rollback, and the policy store. While off, the runner answers `FEATURE_DISABLED` and the Dashboard shows how to enable it. |

The policy document shape, its bounds and the read-only default that applies
until the owner saves a global policy are owned by
[`packages/contracts/src/agent-policy-api.ts`](../packages/contracts/src/agent-policy-api.ts).
Precedence is owned by
[`apps/runner/src/agent-governance/gate-evaluator.ts`](../apps/runner/src/agent-governance/gate-evaluator.ts),
and the rationale by [ADR 0006](adr/0006-policy-governed-coding-agents.md).
Policies are stored per owner in the runner state database, so they survive
restarts and are covered by its backups. The coding broker below enforces
them on every action a coding workflow takes.

## Coding automations

| Variable | Default | Decision |
|---|---|---|
| `AGENT_CODING_ENABLED` | off | Runner only. Lets an automation rule with a `coding` action edit, test, commit, push an `agent/` branch and open a pull request, each action decided by the execution policy. Needs `AGENT_POLICIES_ENABLED` and `AUTOMATIONS_ENABLED`; the runner refuses to start otherwise. It is also the kill switch: setting it back to off fails running coding workflows with `CODING_DISABLED` at their next step, before anything else is published. |
| `AGENT_CODING_PACKAGE_INSTALL_ENABLED` | off | Runner only. Lets a coding workflow install the checkout's npm lockfile once, before the agent starts, in a one-shot `dependency-access` container with lifecycle scripts off. Needs `AGENT_CODING_ENABLED`. Each locked package is still a `package_install` action the policy must allow; with the flag off, a lockfile is ignored and the agent works without installed dependencies. |
| `AGENT_APPROVALS_ENABLED` | off | Runner only. Lets a runner step of a coding workflow (verify, path checks, commit, push, opening the pull request) that the execution policy holds for approval pause the run as `WAITING_FOR_HUMAN` until the owner approves or denies it once on the Dashboard Approvals page. Off: such a step fails as `ACTION_DENIED:APPROVALS_DISABLED`, and the sweeper fails runs still waiting with `APPROVALS_DISABLED`. It also lets a preset agent's tool call that the policy holds for approval open one agent approval, which the refusal names (see `AGENT_APPROVAL_PARK_ENABLED`); off, such a call is only refused. The coding-workflow pause has no effect while `AGENT_CODING_ENABLED` is off. |
| `AGENT_APPROVAL_PARK_ENABLED` | on | Runner only, kill switch. While `AGENT_APPROVALS_ENABLED` is on, a top-level preset agent whose tool call waits on an owner approval is parked: its container and model lease are released, the workspace stays until the approval's deadline, and an approve starts a continuation that retries the call ([ADR 0013](adr/0013-agent-approval-park-and-resume.md)). Needs agent session persistence; agents without a recorded session are not parked. `false`: the call is refused with the pending approval and the same agent retries it once the owner decided. |
| `AGENT_APPROVAL_DEFER_ENABLED` | on | Runner only, kill switch. While `AGENT_APPROVALS_ENABLED` is on, a file write or patch of a preset agent's interactive run that the policy holds for approval is staged in runner state instead of asked for per call, and the owner decides one review bundle when the agent succeeds ([ADR 0014](adr/0014-review-bundles-defer-to-finalize.md)). A `DENY`, a command or any other operation is never staged. `false`: held edits ask and park per call again; bundles already staged are still decided. |
| `AGENT_APPROVAL_TTL_MINUTES` | 60 | Runner only, 1 to 10080. The longest a run waits for a decision. The policy's `approval.ttlSeconds` and the workspace lease (renewed for the wait) can only shorten it; an undecided approval then expires and the run fails with `APPROVAL_EXPIRED`. |
| `AGENT_REMEDIATION_ENABLED` | off | Runner only. Lets `agent_spawn` take `remediate: {runId}` under `ship-pr` or `full-autonomy`: the run fixes failed checks or requested changes on the pull request that ship run opened, re-runs the ship run's verify command, and updates the run's own `agent/` branch with a compare-and-swap push from the commit the runner last pushed there (the `update_branch` class, which the policy must allow). Needs `AGENT_CODING_ENABLED`; the runner refuses to start otherwise. It is also the kill switch: setting it back to off refuses new remediation spawns with `REMEDIATION_DISABLED` and fails running remediation runs with the same code before they push. |
| `AGENT_REMEDIATION_MAX_ATTEMPTS` | 3 | Runner only, 1 to 10. Remediation runs one ship run's pull request may admit. Each is counted durably when it is admitted, failed attempts included, and makes at most one update push; the next spawn is refused with `REMEDIATION_LIMIT`. |

Rule fields (`coding.projectId`, `verifyCommand`, `baseBranch`) and receipt
shapes are owned by
[`packages/contracts/src/coding-actions.ts`](../packages/contracts/src/coding-actions.ts);
the pipeline by
[`apps/runner/src/automation-coding.ts`](../apps/runner/src/automation-coding.ts);
and the rationale by [ADR 0006](adr/0006-policy-governed-coding-agents.md).
Approvals are owned by
[`packages/contracts/src/agent-approvals-api.ts`](../packages/contracts/src/agent-approvals-api.ts)
and [`apps/runner/src/agent-governance/approval-service.ts`](../apps/runner/src/agent-governance/approval-service.ts).

Rollback: set `AGENT_CODING_ENABLED=false` and restart the runner. Running
coding workflows fail with `CODING_DISABLED` and their workspaces close;
branches and pull requests already published stay on GitHub for the owner to
review or delete. Receipts in `coding_actions` stay readable on the run page
and are purged with their workflow. No table is dropped, so turning the flag on
again needs no migration. To stop only the pauses, set
`AGENT_APPROVALS_ENABLED=false`: waiting runs fail with `APPROVALS_DISABLED` on
the next sweep, their approvals expire, and later held steps fail instead of
waiting. Approval records stay readable until their workflow is purged. To
stop only agent parking, set `AGENT_APPROVAL_PARK_ENABLED=false`: agents
already parked still continue or fail on the owner's decision, and later held
calls are refused with their approval instead. To stop only review bundles,
set `AGENT_APPROVAL_DEFER_ENABLED=false`: bundles already staged are still
decided, and later held edits ask and park per call.
To stop only pull request remediation, set `AGENT_REMEDIATION_ENABLED=false`:
remediation runs fail with `REMEDIATION_DISABLED` before their next push, new
remediation spawns are refused, and the branch leases (with their attempt
counts) stay in the runner database, so turning it on again resumes the same
bounds.

## Managed agents

The runner reads the managed-agent settings (`AGENT_*`) in
[`apps/runner/src/config.ts`](../apps/runner/src/config.ts); their defaults and
bounds are the `RunnerAgentsConfigSchema` in
[`packages/contracts/src/config.ts`](../packages/contracts/src/config.ts).
Session persistence is an opt-in:

| Variable | Default | Decision |
|---|---|---|
| `AGENT_SESSION_PERSISTENCE_ENABLED` | `false` | Runner flag. Agents spawned while it is on record their Pi session in the runner state store, and `agent_spawn.continueFrom` can continue a terminal agent's session in a new agent on the same model profile. Off, spawns behave exactly as before and `continueFrom` is refused with `NOT_SUPPORTED`. Turning it off later keeps existing sessions until their retention or workspace close. |
| `AGENT_MAX_SESSION_MESSAGES` | `2000` | The most messages one persisted session may hold. Past it the run continues, but the session is no longer continuable. |
| `AGENT_MAX_SESSION_BYTES` | `7340032` (7 MiB) | The most message bytes one persisted session may hold, with the same outcome. Its maximum keeps a full session, the prompt, and the rest of the start record inside the 8 MiB agent protocol record. |
| `AGENT_SESSION_RETENTION_MS` | `604800000` (7 days) | How long a sealed session stays continuable after its agent ends. The runner then purges its messages. Closing or expiring the workspace deletes its sessions sooner. |
| `AGENT_WORKSPACE_SESSION_BYTES` | `67108864` (64 MiB) | The most message bytes all stored sessions of one workspace may hold together. A continuation copies its predecessor's whole log, so without an aggregate bound each continuation grows the store by up to one full session. A message that would pass the budget leaves its session not continuable (the run continues), and a continuation whose copy would pass it is refused with `LIMIT_EXCEEDED`. Every stored log counts, including one that stopped being continuable, until retention purges it or the workspace closes. Each durable lineage's session database counts its size on disk, write-ahead log included, until its files are deleted; a durable commit that would pass a budget, judged by its request size, is refused, and one that leaves usage over a budget ends the run as `LIMIT_EXCEEDED`. |
| `AGENT_PRINCIPAL_SESSION_BYTES` | `536870912` (512 MiB) | The same budget across every workspace of one owner. |
| `AGENT_GLOBAL_SESSION_BYTES` | `1073741824` (1 GiB) | The same budget across the instance. The three must satisfy workspace ≤ principal ≤ global, and `AGENT_MAX_SESSION_BYTES` may not exceed the workspace budget. |
| `AGENT_DURABLE_RUNTIME_ENABLED` | `false` | Runner flag for the opt-in durable engine. On, `agent_spawn.runtime: "pi-durable"` runs an agent on pi-durable, whose session store the runner keeps per lineage under `agent-sessions-v2/` beside the state database (lineages an earlier release wrote under `agent-sessions/` are sealed: measured and deleted, never continued; see [operations](operations.md#durable-engine-upgrade-pi-durable-130-to-17-and-rollback)), and a continuation resumes the lineage's unfinished work. Off, durable spawns and durable continuations are refused with `NOT_SUPPORTED`, and nothing resumes on its own. The runner reads it only at start, so changing it needs a runner restart, which stops running agents like any restart. The runner loads the engine only while it is on. It needs an agent image built with the durable engine; see [operations](operations.md#durable-agent-engine). |
| `AGENT_CODEX_RUNTIME_ENABLED` | `false` | Runner flag for the managed Codex CLI engine ([ADR 0015](adr/0015-managed-coding-cli-runtimes.md)). On, `agent_spawn.runtime: "codex"` runs one bounded noninteractive Codex turn in the agent container. The CLI reaches the model only through the Model Gateway with the run's lease (API-key mode: the provider key stays in the gateway) and the workspace only through the agent's proxy tools; its own shell and file tools are off. The runner refuses the spawn with `NOT_SUPPORTED` until it finds the CLI in the agent image at a version inside `apps/runner/managed-cli-runtimes.json`, and refuses a model profile that is not on the Responses API. A Codex agent is never continuable. Read at runner start. |
| `AGENT_CLAUDE_CODE_RUNTIME_ENABLED` | `false` | Runner flag for the managed Claude Code engine, with the same rules. Claude Code speaks only the Anthropic Messages API, so the runner refuses a model profile whose API mode is not `messages`; the Model Gateway serves it on `/v1/messages` with the same lease and budget checks. Native subscription login is not available in this release. |
| `AGENT_CODEX_NATIVE_LOGIN_ENABLED` | `false` | Owner opt-in for the native subscription login exception ([security model](security/agent-engines-and-accounts.md#native-subscription-login-the-second-owner-opt-in-credential-exception), ADR 0016 section 1a) for Codex. It requires `AGENT_CODEX_RUNTIME_ENABLED` and the runner keyring (`SECRET_KEYRING_FILE` or `SECRET_KEYRING`), which backs the model credential store; without a keyring the runner refuses to start. On, `agent_spawn.accountConnectionId` may name the caller's own signed-in native connection. That connection's credential home is then mounted into that agent's container only, and the container reaches only the provider's hosts through an attested per-agent proxy. Off, such spawns are refused with `FEATURE_DISABLED`. Leave it off until ADR 0016's open questions are closed for the pinned CLI version. Read at runner start. |
| `AGENT_CLAUDE_CODE_NATIVE_LOGIN_ENABLED` | `false` | The same opt-in for Claude Code. It requires `AGENT_CLAUDE_CODE_RUNTIME_ENABLED` and the same runner keyring (`SECRET_KEYRING_FILE` or `SECRET_KEYRING`). |
| `AGENT_RUNTIME_ACCOUNT_GRANTS_ENABLED` | `false` | Owner opt-in for member grants on organization runtime accounts ([security model](security/agent-engines-and-accounts.md#runtime-account-ownership-and-member-grants), ADR 0016 section 2). On, the owner of an organization account may grant it to a member for one of the owner's projects, and the runner's credential broker honours that grant. The key still stays in the runner. Off, no organization account or grant can be created and an existing grant is not honoured, while revoking a grant or removing a member always works. No run can pay with an organization account yet, because the Model Gateway pays with the run's model profile credential; with account admission on, a grant passes the grant check and is then refused at compatibility. Read at runner start. |
| `AGENT_RUNTIME_ACCOUNT_ADMISSION_ENABLED` | `false` | Owner opt-in for quota-aware runtime account admission ([ADR 0016](adr/0016-runtime-accounts-and-quota-aware-admission.md) section 4; [MCP API](mcp-api/agent-traces-models-and-accounts.md#runtime-accounts-and-admission)). On, every `agent_spawn.accountConnectionId` passes the ordered account checks after the engine is admitted and before anything is reserved, `accountConnectionId` may also name an API-key account that is the stored credential of the selected model profile, and each admitted run pins its account, grant revision and project, so revoking a grant ends only that project's runs. On, it also keeps each account's upstream health from the model turns of its admitted runs: a reported rate limit cools that account down, repeated provider server errors that the Model Gateway itself received on those runs' leases open that provider's circuit for the runs' principal, and both refuse new admissions until they end ([MCP API](mcp-api/agent-traces-models-and-accounts.md#runtime-accounts-and-admission)). That health and each account's quota windows are shown on the Dashboard Runtime accounts page and in `runtime_account_list` `health`; off, both report health as untracked. Off keeps the native-login-only behaviour and writes nothing. It needs the runner keyring (`SECRET_KEYRING_FILE` or `SECRET_KEYRING`). Read at runner start. |
| `AGENT_NATIVE_LOGIN_HOME_ROOT` | `/var/lib/cloud-harness/runtime-homes` | Where the runner keeps per-connection native credential homes. It must be an absolute path without commas. The runner bind-mounts a home into an agent container by host path, so the host and runner paths must be equal; `compose.yaml` mounts it into the runner alone at the same path. A custom value must therefore be set where Compose interpolates it (the shell or the project `.env`), not only in the runner's env file. It holds provider logins: keep it out of backups you share and remove it with the connection data. Compose always mounts it; the runner writes to it only while a native login flag is on. |
| `AGENT_NATIVE_LOGIN_EGRESS_NETWORK` | `cloud-harness-native-login-egress` | The Docker bridge that the runner creates and attests for native-login egress proxies. Nothing else joins it. |
| `AGENT_AUTONOMY_ENABLED` | `false` | Runner owner switch for the autonomous-agent surface of [ADR 0007](adr/0007-autonomous-pi-agents-and-missions.md). On, `agent_result` reports the runner's verdict on an agent. Off, it is refused with `NOT_SUPPORTED`, and nothing else changes. The runner reads it only at start, so changing it needs a runner restart. |
| `AGENT_EVENTS_V2` | `false` | Runner owner switch for the canonical typed agent event stream (`agent_events`, Issue #416). On, `agent_events` projects typed, principal-scoped `AgentEvent` records over the existing `agent_log_watermarks` byte-offset cursor without forking `AgentTraceStore`. Off, `agent_events` is refused with `NOT_SUPPORTED` while `agent_logs` and existing MCP Events webhook names remain unchanged. Read at runner start. |
| `AGENT_MISSIONS_ENABLED` | `false` | Runner owner switch for Track A durable agent checkpoints and Phase 4 mission continuity (Issue #682, [ADR 0007](adr/0007-autonomous-pi-agents-and-missions.md)). On, `AgentCheckpointStore` seals redacted, SHA-256 content-addressed dirty-work manifests in `ArtifactStore` bound to #416's `AgentExecutionIdentity` and `agent_result` projects `latestCheckpoint`. Retention reuses `AGENT_SESSION_RETENTION_MS` (clamped to `ArtifactStore`'s maximum retention; no separate retention key). Off, sealing/restore returns `NOT_SUPPORTED` and `agent_result` omits `latestCheckpoint`. Read at runner start. |
| `AGENT_DURABLE_MAX_LINEAGE_BYTES` | `268435456` (256 MiB) | The most bytes one durable lineage's session database may hold on disk, write-ahead log included; bounded between 1 MiB and 4 GiB. A commit that leaves it over the cap ends the run as `LIMIT_EXCEEDED` and the runner refuses further commits to it. When the run ends, the runner measures the closed database (its write-ahead log checkpointed) against the cap configured then; still over it, the agent is not continuable. The database also counts toward the `AGENT_*_SESSION_BYTES` budgets, so with the defaults the 64 MiB workspace budget, shared with the workspace's other stored sessions, binds before this cap. |
| `AGENT_MAX_RECEIPT_BYTES_PER_LINEAGE` | `33554432` (32 MiB) | The most tool-result bytes (receipts) one agent lineage keeps for replay. Only an agent spawned with session persistence or on the durable engine stores result text at all; past the cap, and for every other agent, the effect ledger keeps the payload and result hashes only, and a repeated call behaves as if its receipt had expired. |
| `AGENT_MAX_COST_MICROS_PER_LINEAGE` | unset (none) | Optional cumulative estimated spend ceiling (micros) across an agent lineage — the root agent, its `continueFrom` continuations, and its delegated `parentAgentId` children. Enforced atomically inside spawn admission via `ModelSpendLedger.admit()`; continuations and children never reset cumulative spend. Unset leaves per-run `maxCostMicros` and principal/profile spend policies unchanged. |
| `AGENT_STUCK_LOOP_STEER_AFTER` | `3` | Identical failing tool calls (same operation, input digest, error code, exit code and output head) after which the runner sends the agent one steer message. `0` turns steering off. Owner: `RunnerAgentLimitsSchema` in `packages/contracts/src/config.ts`. |
| `AGENT_STUCK_LOOP_STOP_AFTER` | `6` | Identical failing tool calls after which the runner ends the agent `LIMIT_EXCEEDED` with `terminalReasonCode` `STUCK_LOOP`. Must be above the steer threshold; `0` turns stopping off. A successful mutation resets the count. |

The [security model](security/agent-context-and-state.md#persisted-agent-sessions) describes
what the session store holds and who can read it. The
[agent tools](mcp-api/agent-sessions-and-engines.md#persisted-sessions-and-continuefrom) describe
`continueFrom` and the status fields.

The durable engine ships only in an agent image built with the
`INCLUDE_DURABLE_RUNTIME=true` build argument, so the default image and its size
are unchanged. Turning `AGENT_DURABLE_RUNTIME_ENABLED` on without that image fails
each durable run at start with an error that names the build argument.

The official Codex and Claude Code CLIs of
[ADR 0015](adr/0015-managed-coding-cli-runtimes.md) ship only in an agent image
built with the `INCLUDE_MANAGED_CLI_RUNTIMES=true` build argument (Compose reads
`AGENT_INCLUDE_MANAGED_CLI_RUNTIMES`). It defaults to `false`, so the default
image and its size are unchanged. The pinned versions live in
`docker/managed-cli-runtimes/package-lock.json` and must stay inside the ranges
of `apps/runner/managed-cli-runtimes.json`; the build fails otherwise. Building
the image with the CLIs does not enable them: `AGENT_CODEX_RUNTIME_ENABLED` and
`AGENT_CLAUDE_CODE_RUNTIME_ENABLED` (table above) do, per engine.

## Compose and logging overrides

`CLOUD_HARNESS_ENV_FILE` selects the runtime environment file. `API_HOST_PORT`
changes the loopback host port. `HOST_JOBS_ROOT` and `HOST_STATE_ROOT` select
the host persistence paths. `LOG_LEVEL` is read by API and runner logging.

`API_HOST`/`RUNNER_HOST`, service ports, and the private `RUNNER_URL` are wired
by Compose. Avoid publishing the API or runner, or changing the ingress proxy from loopback
on an Internet-facing host. Outside Compose, for example when the services share
one pod network, set `API_HOST=127.0.0.1` and `RUNNER_HOST=127.0.0.1` and let
only the ingress listen on `0.0.0.0` (`INGRESS_HOST`), pointing it at the API
with `API_UPSTREAM_HOST`/`API_UPSTREAM_PORT`.

`HOST_ARTIFACT_ROOT` selects the host persistence path for `ARTIFACT_ROOT`, in
the same way the existing job and state host overrides select their mounts.
Keep the artifact mount, state database, runtime configuration, GitHub App
key, optional Cloudflare Access API token, and secret keyring in the coherent
recovery set described in
[`operations.md`](operations.md#backup-and-restore).

## Remote Docker host

The runner drives Docker only through the `docker` CLI and, for terminals, the
Engine API socket, so it can use a Docker daemon in a sidecar instead of the
local one. Set `DOCKER_HOST=unix:///path/to/docker.sock` (for example
`unix:///var/run/tose-docker/docker.sock`) on the runner. The daemon must see
the job, artifact, cache and package directories at the same absolute paths as
the runner, because executors bind-mount them, and it must already hold every
image the runner starts: containers run with `--pull never`. The runner never
publishes container ports, so `docker run -p` not working is no loss. A daemon
started with `--iptables=false` has not been verified, however: Docker enforces
`--internal` networks (agent and provisioning networks) and the separation
between bridge networks with iptables rules that such a daemon does not install,
and the `dependency-access` profile needs the network-guard container to manage
the daemon host's firewall. Until that is verified, set
`WORKSPACE_NETWORK_PROFILE=network-none` on such a host so workspaces start
without a network.

| Variable | Default | Decision |
|---|---|---|
| `DOCKER_ON_DEMAND` | `false` | When `true`, the reaper stops listing toolbox containers while no workspace is active and no toolbox container is live. After any Docker activity, including a toolbox command that starts and ends between two reaper passes, it runs one closing sweep and one final sweep once a container that activity left behind is old enough to remove (6 minutes). It then makes no Docker calls until the next activity. Hourly package garbage collection still runs and calls Docker only when it has a directory to remove that the runner cannot delete itself. Leave it off on a dedicated host. |
| `AGENT_GATEWAY_CONTAINER` | unset | Docker container name of the model gateway. When set, the runner execs into it directly instead of discovering it by Compose project labels, which a non-Compose deployment does not have. |

For such deployments,
[`.github/workflows/tose-images.yml`](../.github/workflows/tose-images.yml)
pushes each stable release's images to Docker Hub as
`digitop/cloudharness-<image>` and attaches `tose-manifest.json` to the GitHub
release. It skips prerelease tags before the protected environment is entered,
refuses a tag whose commit is not on `main`, waits up to 10 minutes for the
GitHub release that semantic-release creates after pushing the tag, and never
replaces a manifest already attached to a release. Written by
[`scripts/build-tose-manifest.mjs`](../scripts/build-tose-manifest.mjs), it pins
every image by `@sha256:` digest and lists the local tags the Docker host must
apply, the model gateway and provisioning proxy containers that run inside it,
their networks, and the API, ingress and runner settings for running beside it.
The workflow runs in the protected `tose-images` environment, which holds the
`DOCKERHUB_USERNAME` and `DOCKERHUB_TOKEN` secrets. The manifest's runner
settings set `WORKSPACE_NETWORK_PROFILE=network-none` for the reason above.
