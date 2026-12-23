# Authentication and local mode security

Part of the [security model](../security-model.md).

## Public authentication and request controls

The default `owner-bearer` mode authenticates one long-lived replayable owner
secret and exposes MCP only. The opt-in `cloudflare-access` mode delegates
login, OAuth discovery/token issuance, and coarse admission to Cloudflare
Access. The origin derives identity only from the verified forwarded Access
assertion; the opaque client bearer is not interpreted as identity. The opt-in
`oidc` mode is for instances hosted by an external platform such as TOSE: the
origin verifies an RS256 bearer token against the issuer's JWKS and accepts it
only when `iss` is the configured issuer, `aud` is exactly this instance's
canonical URL, and `scope` carries the operator scope. A token minted for a
sibling instance therefore fails the audience check even though it shares the
issuer and signing keys. The issuer decides who may connect when it issues the
token; the origin keeps no allowlist and serves no dashboard. It also requires
the RFC 9068 header `typ: at+jwt`, so an ID token from the same issuer is not
accepted as an access token. Because tokens are not introspected, removing a
person at the issuer takes effect only when their issued tokens expire; the
issuer should keep access tokens to 10 minutes or less and re-check its
allowlist on refresh. A signing key withdrawn from the JWKS stops being accepted
at the next successful key fetch (at most 5 minutes), or within 15 minutes while
the JWKS endpoint fails. The issuer therefore publishes a new key before signing
with it, keeps a retired key published until every token it signed has expired,
and serves the same superset from every JWKS replica during a rollout
([key rotation](../configuration.md#oidc-bearer-tokens)). The modes cannot be enabled ambiguously.

Access policies may offer GitHub and Google login, but Cloud Harness keys
authorization only on Access-normalized `(issuer, subject)`; `oidc` mode keys it
on the token's `(iss, sub)` in the same way. Email and display
name are metadata, not linking signals. Subject recovery is an explicit,
collision-checked operator mapping with a redacted audit record; there is no
first-login or same-email takeover path. Cloudflare hostname ownership, Zero
Trust policy, IdP setup, revocation, and client compatibility remain external
operator controls that code and unit tests cannot prove.

The API checks hostname policy and an Origin allowlist before dispatch. In
Access mode, `/dashboard` additionally requires the Access assertion and
same-origin CSRF session for mutations. Browser responses use a strict
allowlist and must not contain the MCP/runner token, Access assertion, raw
secret, GitHub App credential, or minted provider token. The API also applies
bounded request size, process-local request/concurrency limits,
no-store/nosniff headers, and a runner deadline.

These controls are implemented in
[`apps/api/src/request-security.ts`](../../apps/api/src/request-security.ts),
[`apps/api/src/auth.ts`](../../apps/api/src/auth.ts), and
[`apps/api/src/app.ts`](../../apps/api/src/app.ts). Process-local limits reset on
API restart and are not a distributed denial-of-service control.

Dashboard-managed API keys add a separate static-client lane without weakening
the Managed OAuth lane. The public `api.harness.zuey.me` Worker is a fixed
streaming proxy with exactly two paths: `/mcp` to `harness.zuey.me/mcp-api-key`
and `/mcp-gateway` to `harness.zuey.me/mcp-api-key/gateway`; every other path is
`404`. For both it rebuilds a small
header allowlist, discards caller-supplied Cloudflare and forwarding identity,
and injects its own Access service-token headers. The hidden origin path is
protected by a separate path-scoped Access application and audience. The
origin requires both a cryptographically verified assertion for the exactly
pinned gateway service subject and a valid principal-bound API key. Neither
credential is sufficient alone, and the reserved gateway subject is rejected
on the normal `/mcp` and `/mcp-gateway` routes. Keeping the gateway origin route
under `/mcp-api-key/` keeps it inside the same path-scoped Access application.
Managed keys carry no scopes, so every active key, including keys issued before
the gateway path existed, also reaches the MCP gateway of its bound principal:
it can search and `execute` that principal's allowed downstream tools with the
credentials the principal stored for them. Treat a key as the principal's full
static-client authority, and revoke or rotate any key that may have leaked. Before forwarding, the Worker enforces the
manifest-owned aggregate Rate Limiting binding and fails closed if the binding
cannot answer. That edge-local, eventually consistent cap is defense in depth;
the origin still enforces authoritative per-credential concurrency and request
limits. The executable owners are
[`apps/api-key-gateway/src/gateway.ts`](../../apps/api-key-gateway/src/gateway.ts),
[`apps/api/src/auth.ts`](../../apps/api/src/auth.ts), and
[`apps/runner/src/api-key-store.ts`](../../apps/runner/src/api-key-store.ts).

An API key inherits its creator's full MCP authority, including arbitrary
remote command execution. It is not a fine-grained capability and has no tool
scopes. The browser can create, list, and revoke keys only through the existing
Access-authenticated, same-origin CSRF boundary. Plaintext is shown once;
SQLite retains only the SHA-256 digest and non-secret metadata. Expiry is
mandatory (configurable up to 3,650 days, approximately 10 years; choosing a longer lifetime lengthens exposure if the secret is compromised). Revocation takes effect on the next request, and authentication has
no positive cache. Treat disclosure as full account compromise: revoke the key,
inspect redacted audit and request metadata, and create a replacement only
after the leak path is closed.

That authority includes model setup. A principal-bound API key, like an OAuth
MCP client or the owner bearer, can create and update its principal's agent
model profiles through the public `model_*` tools, within the guards described
under Model Setup over MCP: a created profile is saved `DISABLED` until the
owner activates it on the Dashboard, an update that escalates spend, permissions,
or the credential is refused, and a Custom key can reach only an upstream URL
already bound to that credential. A key cannot read, create, or rotate a
provider key, activate a profile, or change a spend policy.

The optional agentkit.best lane adds sign-in without changing the lanes above.
The API selects it by Host: the host of `AGENTKIT_AUTH_RESOURCE` accepts only
agentkit.best access tokens on `/mcp`, every other host keeps the instance
lane, and the MCP gateway is not served on that host. The token is verified
locally (ES256 `at+jwt`, exact issuer and audience, a lifetime of at most two
minutes, the `cloud-harness:workspace` scope) against the issuer's JWKS through
the same bounded key cache as the Access verifier. agentkit.best admits any
signed-in account, so only the subjects in `AGENTKIT_AUTH_SUBJECTS` pass; each
becomes its own `(https://agentkit.best, sub)` principal, never linked by email.
Revoking the grant on agentkit.best stops refresh, so the last token lapses
within about a minute; removing a subject from the list takes effect on the next
API start. A listed agentkit.best account holds the same full MCP authority as
any other principal. The executable owners are
[`apps/api/src/agentkit-jwt-verifier.ts`](../../apps/api/src/agentkit-jwt-verifier.ts)
and [`apps/api/src/auth.ts`](../../apps/api/src/auth.ts); the design is
[ADR 0008](../adr/0008-agentkit-best-identity-kits-and-vault.md).

In owner-bearer mode, rotate `MCP_BEARER_TOKEN` after suspected disclosure and
restart the API. In Access mode, revoke at Access/IdP and verify the edge no
longer forwards an accepted assertion. Rotate `RUNNER_TOKEN` independently and
restart both control services. Review logs for exposure before resuming
service; tokens must not appear in URLs, commands, documentation, or source
control.

### Inbound MCP OAuth: Cloudflare Access is the authorization server

This is the canonical explanation of the Managed OAuth lane; other pages link
here instead of restating it. In `cloudflare-access` mode, Cloudflare Zero
Trust Access with Managed OAuth enabled is both the OAuth authorization server
that MCP clients see and the public protection layer in front of the origin.
The client-facing bearer and the origin-facing assertion are different
credentials:

```mermaid
sequenceDiagram
  participant C as MCP client
  participant A as Cloudflare Access / Managed OAuth
  participant I as GitHub or Google IdP
  participant O as Cloud Harness origin

  C->>A: MCP initialize without token
  A-->>C: 401 + protected-resource metadata challenge
  C->>A: OAuth discovery / registration / authorization
  A->>I: Authenticate operator
  I-->>A: Access identity
  A-->>C: Opaque OAuth access + refresh tokens
  C->>A: MCP request with opaque bearer
  A->>O: Forward request + signed Cf-Access-Jwt-Assertion
  O->>O: Verify signature, issuer, audience, expiry
  O-->>A: MCP response
  A-->>C: Principal-bound MCP response
```

1. An unauthenticated MCP request stops at Access, which answers with the
   OAuth protected-resource challenge and discovery path.
2. Discovery, dynamic client registration where enabled, browser
   authorization, token issuance, refresh, and revocation all terminate at
   Access. Cloud Harness does not issue or refresh client tokens.
3. GitHub and Google authenticate the operator as Access identity providers.
   Cloud Harness never treats either provider as its OAuth server.
4. The client presents an opaque bearer to Access. Access validates it at the
   edge and forwards a signed `Cf-Access-Jwt-Assertion`. The origin verifies
   that assertion against the pinned issuer, audience, and JWKS
   ([`access-jwt-verifier.ts`](../../apps/api/src/access-jwt-verifier.ts)) and
   derives the principal from it ([`auth.ts`](../../apps/api/src/auth.ts)); it
   never uses the opaque bearer as identity or validates it.
5. Access is only the public authentication and admission edge. It does not
   join the Compose control network and gains no API-to-runner, Docker,
   workspace, or repository credential authority.
6. The Managed OAuth endpoint and the static API-key endpoint described above
   are separate, non-interchangeable lanes with independent trust boundaries.

The repository owns the origin side: assertion verification, principal
derivation, and the post-deploy canary in
[`deploy-canary.mjs`](../../scripts/deploy-canary.mjs), which calls MCP through
Access with a service token; it proves the edge-to-origin assertion path, not
the interactive Managed OAuth client flow. The Access application,
its policies, IdPs, Managed OAuth settings, redirect allowlist, and revocation
are operator-owned live Cloudflare configuration, set up through the
[Cloudflare Access rollout](../deployment.md#cloudflare-access-rollout). Token and
session lifetimes are covered in
[Inbound MCP OAuth session lifetimes](#inbound-mcp-oauth-session-lifetimes).

### Inbound MCP OAuth session lifetimes

Three lifetimes govern a Managed OAuth client and must not be conflated:

- the **access-token lifetime** stays short, because every refresh re-checks
  the Access policy; lengthening it delays revocation without reducing
  sign-ins;
- the **OAuth grant (refresh) session** decides how long a client stays signed
  in without an interactive login; and
- the **browser Access session** for the dashboard is a separate Access
  setting that Cloud Harness does not read or change.

Dashboard Settings can read and update the first two through an optional
runner-only Cloudflare API token. That token is control-plane authority over
the protected Access application, so it follows the GitHub App key boundary:
the API blanks it, and the ingress, executors, logs, and Dashboard responses
never receive it. [`scripts/verify-compose-boundaries.mjs`](../../scripts/verify-compose-boundaries.mjs)
enforces the Compose side. Scope the token to one account with
**Access: Apps and Policies Write**, or **Read** for a read-only integration.
Cloudflare offers only a full-application update, so a token that can change
the grant can also change the application's policies and hostname coverage;
treat its disclosure like a compromise of the Access edge and revoke it in
Cloudflare.

Writes fail closed. The adapter re-reads the application, refuses the save when
its OAuth configuration changed since the operator loaded the page, changes
only the two grant fields, keeps policies attached by reference, and reports
success only after a matching read-back. SCIM-enabled and non-self-hosted
applications, and applications with an attached policy that has no id (which a
PUT could only send inline, as a possible new policy), are refused because
their full state cannot be round-tripped. An omitted Managed OAuth `enabled`
flag on an existing OAuth configuration counts as on, as Cloudflare documents;
an absent configuration or an ill-typed flag counts as off. On
startup the runner applies the provider maximum only to a new install whose
grant duration has never been set explicitly; it never overwrites a customised
grant or an explicit access-token lifetime outside the panel bounds, and offers
**Adopt** in Settings instead. Provider writes from one runner are serialized,
so the startup default cannot replace a concurrent Dashboard save. The revision
check is a read-then-write guard, not an atomic compare-and-swap at Cloudflare:
an edit made directly in Zero Trust between the adapter's re-read and its PUT is
not detected, and the PUT replaces it. Dashboard
saves are audited as `settings.oauth_grant.changed`; the startup default has no
acting principal, so it is logged by the runner and shown in Settings as applied
automatically at first start. A PUT that times out or fails server-side is
reported as unconfirmed, never as unchanged. The owners are
[`apps/runner/src/cloudflare-access-oauth-provider.ts`](../../apps/runner/src/cloudflare-access-oauth-provider.ts)
and
[`apps/runner/src/oauth-grant-settings-service.ts`](../../apps/runner/src/oauth-grant-settings-service.ts);
the provider boundary and the deferred owned authorization server are recorded
in [ADR 0002](../adr/0002-inbound-oauth-grant-provider.md). The Cloudflare
exchange is unit-tested against a fetch double, not verified against a live
account.

The same adapter edits the Managed OAuth redirect allowlist
(`oauth_configuration.dynamic_client_registration.allowed_uris`) from Dashboard
Settings, under the same write rules: re-read, revision check, a PUT that
changes only that list, and an order-insensitive read-back that must come from
the same supported, Managed-OAuth-enabled application (a GET naming another
application id is refused) and hold exactly the written entries, no more and no
repeats. The BFF forwards the OAuth settings view only when it matches the
strict `OAuthGrantSettingsViewSchema`. The allowlist
decides where Access may deliver authorization codes, so the runner validates
every entry it adds before calling Cloudflare: a literal `https://`, or
`http://` on `localhost` and `127.0.0.1` only; the host as typed must be the
host the URL parser reads; no backslash, control character, credentials, query
string, or fragment; a wildcard only as a trailing `/*`, never origin-wide on a
public host. Entries Cloudflare already holds, such as a native app's
custom-scheme callback, are kept unchanged. Invalid entries are reported by
position, never echoed. A provider list that is malformed, holds more entries
than a save may send, or holds an entry with whitespace, a control character, a
query string, credentials, a fragment, or excess length is neither shown nor
replaceable from the Dashboard: the panel says why and points to Zero Trust, so
such a value never reaches the browser or an audit record. The Gemini preset allows
`https://oauth-redirect.googleusercontent.com/r/*` because Gemini's callback
carries a per-account id, the same shape as the existing ChatGPT
`connector/oauth/*` entry; the Access policy, not the callback, still decides
who receives a token. Like the network default and the grant, this is an
instance-wide setting that any authenticated dashboard principal may change,
because every principal admitted by the Access policy is a trusted operator
(see [Intended use](../security-model.md#intended-use)). Saves are audited as
`settings.oauth_redirect_uris.changed` with the added and removed URIs. The
dynamic-registration and loopback flags are shown but never written. The
validator and presets live in
[`packages/contracts/src/oauth-grant-settings.ts`](../../packages/contracts/src/oauth-grant-settings.ts).

Dashboard Settings can also register an OAuth client for the Gemini web app,
whose own registration fails against Managed OAuth. The runner, not the API,
posts the RFC 7591 registration: it discovers the endpoint from the Access team
domain (`CLOUDFLARE_ACCESS_ISSUER`, which the runner reads from the same
runtime environment as the API) and refuses an endpoint on another origin. Both
requests reject redirects, stop after 10 seconds or when the dashboard request
is cancelled, and read at most 64 KiB of response body. The
registration endpoint is public and needs no Cloudflare credential. Input is
limited to one Gemini per-account callback
(`https://oauth-redirect.googleusercontent.com/r/<id>`), the client is always
`client_secret_post`, and an answer that does not echo that callback and method
is discarded. When the provider integration can read the allowlist, a callback
that is not on it is refused before any request. The client secret passes
through once: the runner returns it in the operation result, the BFF forwards
it only inside the strict `OAuthClientRegistrationResultSchema` with
`Cache-Control: no-store`, and both shells hold it in page state until the
operator dismisses it, navigates, or leaves the page; the legacy shell also
drops an answer that arrives after Settings re-rendered. It is never stored,
logged, or audited; the audit event `oauth_client.registered` records only the
client ID, not the per-account callback. A registered client grants nothing by
itself: a token still requires passing the Access policy. Cloudflare returns no
registration access token, so Cloud Harness cannot list or delete these
clients; remove them in Zero Trust.
The owner is
[`apps/runner/src/oauth-client-registrar.ts`](../../apps/runner/src/oauth-client-registrar.ts).

## MCP gateway egress and credential resolution

The `/mcp-gateway` composition root adds the first user-configurable API egress
path in this system. Three facts define its boundary.

1. **The API dials principal-configured MCP URLs.** Endpoints are validated at
   write time and again before every request: https-only (cleartext HTTP only in
   `owner-bearer` mode, and only with both `MCP_GATEWAY_ALLOW_INSECURE_HTTP` and
   `MCP_GATEWAY_ALLOW_PRIVATE_ENDPOINTS`), no URL userinfo, query, or fragment,
   and rejection of loopback, private, link-local, CGNAT, and cloud-metadata
   targets. The socket is **pinned at connect time** to the addresses that
   validation resolved through a dedicated undici `Agent`, so a rebinding
   resolver cannot redirect a credentialed request. Redirects are refused, and
   the body and connection lifetime are bounded. This traffic uses only the
   API's dedicated egress network; the runner never dials a configured URL.
2. **The runner resolves referenced global secrets to the API over the existing
   service-token channel.** Resolution is scoped to one server and an explicit
   `execute` or `connect` purpose, is refused for a disabled server and for a
   denied or unknown tool on the `execute` path, and is audited as
   `mcp_gateway.credentials_resolved`. A resolved value never reaches a
   browser, tool result, trace, or log; error and text redaction covers raw and
   encoded forms. The API attaches the resolved headers only to a request whose
   origin and pathname equal the configured endpoint's — the MCP requests the
   server is configured for. A request to any other origin or path, including a
   redirect target, a discovery probe, or an OAuth metadata fetch, never carries
   them.
3. **Honest residual risk.** The API process heap becomes a place where a
   plaintext global secret exists while a credentialed downstream call is in
   flight, and because the principal chooses both the `secretRef` and the
   endpoint, a principal who references a secret authorizes sending that secret
   to that endpoint. **An API-process compromise is therefore a global-secret
   compromise**, and the URL policy, socket pinning, header scoping, and
   redaction limit that exposure without eliminating it. Treat API-process
   memory as secret-bearing: do not attach debuggers, heap dumps, or core dumps
   to a running API, and rotate the referenced secrets if that boundary is
   crossed.

## Downstream MCP OAuth client

The gateway can also hold an OAuth grant for a downstream MCP server. This is
an **outbound** credential that Cloud Harness obtains and presents to a
third-party server; it is not the inbound Cloudflare Access Managed OAuth lane
that admits clients to Cloud Harness, and neither lane's tokens or
configuration reach the other. The [MCP gateway](../mcp-gateway.md#downstream-oauth)
records the product decisions; the controls below are the boundary.

- **Authorization is user-initiated and bound.** Only an explicit dashboard
  Connect creates a flow. The flow uses PKCE with `S256` and a high-entropy
  `state` that is stored only as a hash, is single-use and short-lived, and is
  bound to the starting principal and server; a foreign principal's callback
  finds no flow. The callback derives its redirect target from the stored
  flow, never from a query parameter, checks the authorization response `iss`
  against the expected issuer, and the token request is bound to the
  configured MCP resource (RFC 8707). Background Test, Refresh, and `execute`
  can use or refresh an existing grant but cannot register a client, exchange
  a code, or open a browser; they return `AUTHORIZATION_REQUIRED` instead.
- **Grants stay in the runner, encrypted.** Grants and pending flows are
  sealed with the runner keyring under associated data naming the principal,
  the record kind, and the record (server and generation for a grant, flow for
  a pending flow), so a ciphertext copied to another principal or record fails
  to decrypt. The API loads a grant over the internal
  service-token channel only for the call that needs it. Rotated tokens are
  saved with a generation compare-and-swap so a stale refresh cannot overwrite
  a newer token. Owners:
  [`apps/runner/src/mcp-oauth-store.ts`](../../apps/runner/src/mcp-oauth-store.ts)
  and [`apps/api/src/mcp-gateway/oauth-provider.ts`](../../apps/api/src/mcp-gateway/oauth-provider.ts).
  The `secrets:rekey` entry point re-encrypts these tables too; see
  [secret key rotation](../operations.md#secret-key-rotation).
- **No token in any view.** Server views, the OAuth status projection,
  dashboard responses, traces, logs, and audit details carry no access token,
  refresh token, code, verifier, or client secret. Stored errors are scrubbed
  of credential-shaped values before persistence.
- **OAuth traffic is SSRF-hardened separately from MCP traffic.** Discovery,
  registration, token, and revocation requests go through
  [`apps/api/src/mcp-gateway/oauth-fetch.ts`](../../apps/api/src/mcp-gateway/oauth-fetch.ts):
  each URL is validated against the same gateway URL policy and the socket is
  pinned to the validated addresses, redirects are refused, and the response
  is read under the gateway byte and time caps. Static MCP headers never reach
  these requests, and the bearer token is attached only to requests for the
  configured MCP endpoint.
- **Audited.** Start, completion, refresh, failure, reauthorization,
  revocation, and disconnect write `mcp_oauth.*` audit events carrying the
  issuer, scopes, or outcome, never secret material.

Residual risk follows the gateway pattern above: the API heap holds a
plaintext token while a downstream call is in flight, and a principal who
connects a server authorizes Cloud Harness to act at that server with the
granted scopes. Disconnect revokes best effort only; a server without a
revocation endpoint keeps honouring an issued token until it expires.

## Local stdio security model

Local stdio mode intentionally alters the trust boundary compared to the remote Docker executor:

### Host authority vs Docker isolation

- Commands executed in local mode (`exec_run`, shells, sessions, tasks) run with the authority of the current host user.
- File path confinement ensures that tool-supplied file paths and working directories cannot resolve outside the canonical workspace root.
- **Path confinement is not an OS command sandbox.** A command running under `exec_run` or in a shell can still access anything accessible to the host user. Never claim local stdio mode is a sandboxed environment.

### Filesystem confinement policy

- The workspace root is canonicalized once at startup from the `--workspace` argument using `realpath`.
- Relative paths, lexical traversal (`..`), absolute paths, and null bytes are rejected before resolution.
- Symlinks are resolved against the canonical root; attempts to escape via symlinks or parent symlinks fail with a structured error.
- `workspace_close` is terminal and idempotent: it terminates child processes and marks the workspace closed, but **never deletes or modifies the user's project folder**.

### Environment curation and secret isolation

- Child subprocesses do not inherit the complete host environment.
- An allowlist provides standard system variables (`PATH`, `HOME`, `USER`, `SHELL`, `LANG`, etc.).
- Cloud Harness tokens, bearer secrets, GitHub App credentials, session secrets, and database URLs are actively scrubbed.
- Reserved control prefixes (`HARNESS_*`, `CH_*`) cannot be overridden by tool input.
- Additional host environment variables can be explicitly forwarded via `--env <NAME>`.

### Process cleanup

- Local long-running children are launched in POSIX process groups.
- Cancellation, workspace close, signal receipt (SIGINT, SIGTERM), and process exit trigger process-group termination (`SIGTERM` followed by a grace period and `SIGKILL` escalation).

### Network Git and push opt-ins

- Network Git operations (`git_fetch`, `git_pull`) and Git push (`git_push`) are disabled by default in local mode.
- Enabling them requires explicit startup flags (`--git-network` and `--git-push`).
- Local Git operations use the user's existing checkout configuration and credentials only when authorized by these flags.

### Unsupported capabilities

- `exec_run` with `privileged: true`, `github_action`, and `github_read` are unsupported in local v1 and return immediate structured capability errors.

### Local multi-workspace mode

`--workspace-config` keeps the same host-user trust boundary for every
registered root; it adds roots, not isolation. It is for one trusted operator,
never for mutually untrusted users.

- Only the operator-owned registry file can register a root. No MCP operation
  adds, moves, or renames one, and overlapping or nested roots are refused at
  startup so path confinement of one root cannot reach into another.
- Each root has its own path policy and process manager. A command in one root
  still runs with host authority and can read the others; confinement applies to
  tool-supplied paths only.
- A root is pinned to its canonical path and device/inode at startup. A replaced
  or unmounted root fails closed with `UNAVAILABLE` instead of running against
  whatever now occupies the path.
- Network Git and push stay off unless the operator enables them, globally with
  `--git-network`/`--git-push` or per root in the registry.
- The local HTTP endpoint requires the owner bearer token, applies the same
  host, origin, and rate-limit checks as the remote API
  ([`request-security.ts`](../../apps/api/src/request-security.ts)), binds to
  loopback by default, and keeps no shared active-workspace state between
  requests. Binding it to a non-loopback address exposes host-user execution to
  anyone holding the token.

## Repository capability introspection and authorization preflight

To prevent late-stage workflow failures where an agent completes extensive edits before discovering that pushing or publishing is unauthorized, Cloud Harness exposes preflight authorization state:

- **`workspace_capabilities` and `workspace_status`:** Inspectable at any point without modifying state, minting tokens, or launching containers. Returns structured `capabilities.repository` (`read`, `push`, `issuesRead`, `issuesWrite`, `pullRequestsRead`, `pullRequestsWrite`), `permissions`, and `operations`.
- **Policy-driven derivation:** Capabilities reflect Cloud Harness security policy:
  - In `owner-bearer` mode, write capabilities require a configured GitHub App installation on GitHub repositories.
  - In `cloudflare-access` and `oidc` modes, write capabilities are derived from verified GitHub App installation grants bound to the authenticated principal.
  - In local stdio mode, capabilities reflect explicit operator flags (`--git-push`, `--git-network`).
- **Structured denial error:** Unauthorized operations reject immediately with `REPOSITORY_OPERATION_NOT_AUTHORIZED` (403, non-retryable) indicating the exact `operation`, `repository`, and `requiredCapability` (e.g. `repository.push`, `repository.issuesWrite`, `repository.pullRequestsWrite`).
