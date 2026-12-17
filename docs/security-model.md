# Security model

## Intended use

Cloud Harness MCP is for one authenticated trusted owner, or a named set of
mutually trusted operators in one security domain, operating owner-approved
repositories. It is not an anonymous service, a general team sandbox, or a
hostile multi-tenant platform. Principal-qualified authorization prevents
accidental cross-operator access; it does not strengthen the shared-kernel
executor boundary.

`exec_run`, interactive shells and sessions, detached tasks, repository hooks,
skill scripts, and repository-defined deployments are intentional remote code
execution inside the executor. Public authentication controls who may request
that execution; it does not make the repository code trustworthy.

## Trust boundaries

Trusted control plane:

- the VPS, Docker daemon, deployment identity, nginx, API, runner, runtime
  configuration, and executor image;
- the rootful runner's Docker socket mount, which is host-root-equivalent
  authority.

Untrusted execution input:

- repository content, dependencies, Git metadata, hook and deployment
  manifests, skills, memories, commands supplied through tools, and webhook
  event data received by automations.

The API is deliberately separated from Docker authority. A credential-free
TCP proxy is the only Compose service with a loopback-published port. It joins
the API frontend network but not the API/runner control network, and the API
joins the internal frontend and control networks plus a dedicated egress
network required to retrieve the configured Cloudflare Access JWKS. JWKS
fetching remains limited by the verifier's fixed URL, redirect rejection,
timeouts, response bounds, and key-cache controls. The runner has no
published port and is the only service with `/var/run/docker.sock`; it uses a
separate egress network for DNS validation, optional GitHub App calls, and
the optional Cloudflare Access API integration while the API/runner control
network remains internal.
The executor does not receive that socket, host credentials, or arbitrary host
mounts. The exact container flags are owned by
[`apps/runner/src/workspace-service.ts`](../apps/runner/src/workspace-service.ts);
Docker-backed checks live in
[`test/integration/docker-sandbox.docker.test.ts`](../test/integration/docker-sandbox.docker.test.ts).

Rootful Docker and a shared kernel remain the principal limitation. A runner
compromise can control the host, and a container escape crosses the executor
boundary. Do not expose this design to mutually distrustful tenants. That
requires a separate execution host or VM/microVM-grade boundary, quota-backed
storage, per-tenant identity/authorization, and stronger abuse controls. For the
architectural roadmap, hardware-isolated microVM criteria, and formal owner
gating governing future multi-tenant platform expansion, see
[`docs/adr/0001-multi-tenant-isolation-and-haas-ladder.md`](adr/0001-multi-tenant-isolation-and-haas-ladder.md).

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
([key rotation](configuration.md#oidc-bearer-tokens)). The modes cannot be enabled ambiguously.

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
[`apps/api/src/request-security.ts`](../apps/api/src/request-security.ts),
[`apps/api/src/auth.ts`](../apps/api/src/auth.ts), and
[`apps/api/src/app.ts`](../apps/api/src/app.ts). Process-local limits reset on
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
[`apps/api-key-gateway/src/gateway.ts`](../apps/api-key-gateway/src/gateway.ts),
[`apps/api/src/auth.ts`](../apps/api/src/auth.ts), and
[`apps/runner/src/api-key-store.ts`](../apps/runner/src/api-key-store.ts).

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
[`apps/api/src/agentkit-jwt-verifier.ts`](../apps/api/src/agentkit-jwt-verifier.ts)
and [`apps/api/src/auth.ts`](../apps/api/src/auth.ts); the design is
[ADR 0008](adr/0008-agentkit-best-identity-kits-and-vault.md).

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
   ([`access-jwt-verifier.ts`](../apps/api/src/access-jwt-verifier.ts)) and
   derives the principal from it ([`auth.ts`](../apps/api/src/auth.ts)); it
   never uses the opaque bearer as identity or validates it.
5. Access is only the public authentication and admission edge. It does not
   join the Compose control network and gains no API-to-runner, Docker,
   workspace, or repository credential authority.
6. The Managed OAuth endpoint and the static API-key endpoint described above
   are separate, non-interchangeable lanes with independent trust boundaries.

The repository owns the origin side: assertion verification, principal
derivation, and the post-deploy canary in
[`deploy-canary.mjs`](../scripts/deploy-canary.mjs), which calls MCP through
Access with a service token; it proves the edge-to-origin assertion path, not
the interactive Managed OAuth client flow. The Access application,
its policies, IdPs, Managed OAuth settings, redirect allowlist, and revocation
are operator-owned live Cloudflare configuration, set up through the
[Cloudflare Access rollout](deployment.md#cloudflare-access-rollout). Token and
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
never receive it. [`scripts/verify-compose-boundaries.mjs`](../scripts/verify-compose-boundaries.mjs)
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
[`apps/runner/src/cloudflare-access-oauth-provider.ts`](../apps/runner/src/cloudflare-access-oauth-provider.ts)
and
[`apps/runner/src/oauth-grant-settings-service.ts`](../apps/runner/src/oauth-grant-settings-service.ts);
the provider boundary and the deferred owned authorization server are recorded
in [ADR 0002](adr/0002-inbound-oauth-grant-provider.md). The Cloudflare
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
(see [Intended use](#intended-use)). Saves are audited as
`settings.oauth_redirect_uris.changed` with the added and removed URIs. The
dynamic-registration and loopback flags are shown but never written. The
validator and presets live in
[`packages/contracts/src/oauth-grant-settings.ts`](../packages/contracts/src/oauth-grant-settings.ts).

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
[`apps/runner/src/oauth-client-registrar.ts`](../apps/runner/src/oauth-client-registrar.ts).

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

## MCP Events webhook egress

[MCP Events](mcp-api.md#mcp-events-webhook-delivery) add a second
principal-chosen API egress destination: the webhook callback URL a client
passes to `events/subscribe`. The boundary reuses the gateway's address policy
and adds these decisions:

- **The API dials; the runner never does.** The runner records events in its
  state database and leases due deliveries, with their unsealed signing
  secrets, to the API over the service-token channel. Only the API's egress
  network reaches a callback.
- **Callback URLs are public HTTPS only.** No embedded credentials, no
  fragment, and no loopback, private, link-local, CGNAT, or metadata target.
  The URL is validated at subscribe time and re-resolved and re-validated
  before every attempt, with the socket pinned to the validated addresses, so
  a hostname that later rebinds inward is never dialled. Redirects are not
  followed (a `3xx` counts as a failed attempt), and resolution, request time,
  and response size share one bound.
- **Proof of control before delivery.** A signed verification challenge must
  be echoed before a principal's first subscription to a callback URL, so a
  client cannot direct signed traffic at an endpoint it does not control.
- **Minimal payloads.** Events carry identifiers, statuses, codes, and
  timestamps, never command text, output, prompts, or messages. Recorded
  failure reasons are server-generated categories, never the receiver's
  response body; the dashboard shows only the callback origin, because a path
  can carry receiver routing tokens.
- **Sealed secrets.** Webhook secrets are encrypted with the runner keyring,
  bound to the subscription and secret generation, never returned by any
  listing, and re-sealed by the `secrets:rekey` entry point.
- **Revocation tracks the credential.** A subscription created over a managed
  API key is revoked when the next delivery is claimed after that key is
  revoked or expires. Dashboard revocation is not a block list: the client can
  re-subscribe while its credential stays valid. Subscribe, rotation,
  unsubscribe, and revoke actions are recorded in the audit log as
  `mcp_event.*` entries.

Residual risk: a principal can make the API send small signed requests to any
public HTTPS endpoint that answers the challenge. That is accepted for this
single-owner harness and is bounded by the per-principal subscription quota.
The executable owners are
[`apps/api/src/events/webhook-sender.ts`](../apps/api/src/events/webhook-sender.ts),
[`apps/api/src/mcp-gateway/url-policy.ts`](../apps/api/src/mcp-gateway/url-policy.ts),
and [`apps/runner/src/mcp-event-service.ts`](../apps/runner/src/mcp-event-service.ts).

## Webhook automation ingress

Webhook automations (off unless `AUTOMATIONS_ENABLED`) let a GitHub, Linear,
Jira, or owner-signed custom webhook start a budgeted agent run. They add the
only public route that carries no bearer, Access assertion, or API key,
`/integrations/webhooks/<provider>/<connectionId>`, because those senders
cannot authenticate to Cloudflare Access. The decisions that keep that safe:

- **The signature is the authentication.** Each connection has its own secret,
  generated server-side, sealed with the runner keyring (and re-sealed by
  `secrets:rekey`), and shown once on create or rotate. The owner pastes it into
  the provider. The one exception is Linear: a webhook created on Linear's
  settings page signs with a secret Linear generates (the page cannot set one), so a Linear
  connection's create or rotate call may take that value as a write-only
  `signingSecret`. It replaces the generated secret (there is never a second
  secret to fall back to), is sealed the same way, and is never returned, logged,
  or echoed in an error or audit record; the call then returns no secret, and
  the connection summary reports only the non-secret `secretSource`
  (`generated` or `supplied`). Its
  bounds are owned by `packages/contracts/src/automations-api.ts`, and every
  other provider refuses it. The runner checks the provider's HMAC-SHA256 signature in constant time over
  the exact bytes the API forwarded uninflated and unparsed; nothing is parsed
  before it verifies. Rotation takes effect immediately with no grace window. An
  unknown, disabled, or deleted connection, a provider segment that does not
  match the connection, a bad signature, and a stale timestamp all return the
  same `401`, so the route is not an oracle for connection ids.
- **Replay is bounded per provider.** GitHub signs only the body, so a captured
  delivery is caught by delivery-id and body-digest dedupe. Linear, Jira, and
  custom deliveries must also carry a signed timestamp inside a short window
  (Linear's documented window on `webhookTimestamp`, Jira's body `timestamp`,
  and the custom `X-CloudHarness-Timestamp`, which is part of the signed text),
  so a captured body cannot be replayed once dedupe retention lapses. The
  windows are owned by each adapter. The cost is that a provider retry sent
  after the window is refused. Jira's window is wide enough to cover its
  documented retry schedule, and its retries are deduped on the webhook
  identifier, which stays the same across them.
- **Only allowlisted headers cross the boundary.** The ingress forwards the
  body and the provider's headers named in `AUTOMATION_WEBHOOK_HEADERS`, and the
  runner schema refuses any other header, so no request metadata reaches
  matching or prompts.
- **Ingress and management are separate surfaces.** The public route only
  ever calls the runner's `webhook_ingest` operation. Rule, run, and connection
  management is reachable only through the authenticated Dashboard BFF and the
  `automation_*` MCP tools ([MCP API](mcp-api.md#automation-management-tools)),
  which take the principal and scopes from the authenticated session. Connections,
  their secrets, and outbound credentials are not exposed to MCP at all, and a
  rule created over MCP is always saved disabled so the owner reviews it before
  any delivery can start a run.
- **The API only bounds the request.** The ingress is mounted only when
  enabled, checks the host, answers a malformed connection id with the same
  `401`, and keeps a process-local rate window per connection id, so traffic
  aimed at other ids cannot exhaust a real connection's window and a webhook
  burst cannot consume the MCP pre-auth budget. The runner adds
  per-connection delivery dedupe, by delivery id and by a digest of the signed
  content (the body, plus the signed timestamp for custom webhooks) so a
  captured request replayed under a new delivery id is a duplicate, and a
  per-connection delivery rate.
- **Event data is untrusted input.** Each adapter admits only label and state
  transitions (GitHub label additions; Linear transitions derived from
  `updatedFrom`; Jira transitions from the changelog); other events are
  recorded as ignored and unreadable bodies as quarantined. The raw payload is
  never stored, only its digest and bounded normalized fields, and the title
  and body are cleared after matching, so a replay re-matches stored fields and
  its prompt carries no event text. Rule matching is deterministic and never
  consults a model. The prompt places event text after the owner's instructions
  in a fenced untrusted block whose delimiter is stripped from the event text.
- **Events never choose what runs.** A GitHub run checks out the event's
  repository only when it equals the rule's `match.repository`; every other
  provider's rule must pin `action.repository` (`automationRuleProblem`). The
  custom envelope (`AutomationCustomEnvelopeSchema`) is fixed and strict, with no
  field for a repository, workspace, profile, tool, command, or instruction. The
  profile, tools, instructions, ref, and budget always come from the rule.
- **Triggers are narrow and opt-in.** A rule matches an exact scope (repository,
  Linear team, Jira project, or custom event name) and label or target state,
  starts disabled, ignores bot senders by default, and, when `GITHUB_APP_SLUG`
  is configured, always ignores this harness's own GitHub App. Posted comments
  do not raise label events, so the harness cannot re-trigger itself either
  way. An optional actor allowlist narrows it further; it is compared only with
  stable identifiers (GitHub login, Linear user id or email, Jira account id),
  never with a display name the actor can edit.
- **The agent is read-only unless a GitHub rule opts into coding.** Each run
  opens a fresh `network-none` workspace
  on the rule's ref (the default branch unless set) and spawns an agent whose
  proxy operations are limited by the rule contract to the read-only set, with
  the rule's budget. A pull request's head is not checked out. Its only writes
  are an optional single comment per run, edited from progress to result, with
  `@` mentions neutralized, and, for GitHub pull requests, one check run through
  the brokered `check_run_create`/`check_run_update` actions. An installation
  without the `checks` permission degrades to the comment alone. A GitHub rule
  with a `coding` action follows [Coding automations](#coding-automations)
  instead; Linear, Jira, and custom rules cannot carry one
  (`automationCodingProblem`).
- **Outbound credentials stay in the runner.** A Linear API key or Jira email
  and API token is sealed per connection under its own keyring context, is never
  returned (summaries expose only `outboundConfigured`), and is unsealed only
  inside the runner's publisher, which sends it to Linear's fixed GraphQL
  endpoint or to the connection's Jira site. It never reaches a workspace,
  agent, log, or audit payload.
- **Jira posting is pinned to a checked public address.** The Jira site is an
  owner-supplied `https` origin that refuses IP literals, ports, paths, and
  internal names. At publish time the provider HTTP client resolves it once,
  refuses private and reserved addresses, connects to the address it checked,
  and never follows redirects, so DNS rebinding cannot steer the credential to
  an internal host. Issue links are built from that site, never from a URL in
  the payload.

Residual risk: anyone who can add a label or move an issue in a watched
repository, team, or project, or who holds a custom connection's secret, can
spend that rule's budget, bounded by cooldown, per-rule and instance
concurrency, and the per-connection delivery rate; prompt injection through
event text can still shape the read-only answer that may be posted. Approvals,
coding runs outside GitHub, and Linear or Jira OAuth apps are not supported. The
executable owners are
[`apps/api/src/automations/webhook-ingress.ts`](../apps/api/src/automations/webhook-ingress.ts),
[`apps/api/src/automations/automation-tools.ts`](../apps/api/src/automations/automation-tools.ts),
the `apps/runner/src/automation-<provider>.ts` adapters registered in
[`apps/runner/src/automation-providers.ts`](../apps/runner/src/automation-providers.ts),
[`apps/runner/src/automation-service.ts`](../apps/runner/src/automation-service.ts),
[`apps/runner/src/model-provider-http.ts`](../apps/runner/src/model-provider-http.ts),
and [`packages/contracts/src/automations-api.ts`](../packages/contracts/src/automations-api.ts).

## Coding automations

A rule with a `coding` action (off unless `AGENT_CODING_ENABLED`, which needs
`AGENT_POLICIES_ENABLED` and `AUTOMATIONS_ENABLED`) lets a labelled issue
become a pull request. The agent may now change files and run commands, so the
boundary moves from "read-only" to "every action is decided, and only the
runner publishes":

- **Identity comes from the rule, never the payload.** The principal is the
  rule's owner, the project is the rule's `coding.projectId`, and the policy is
  the owner's global and project head, pinned on the workflow when it starts.
  Fields in the webhook body that name a principal, project, policy or base
  branch are ignored.
- **Every action goes through one gate.** The coding broker
  ([`apps/runner/src/agent-governance/action-broker.ts`](../apps/runner/src/agent-governance/action-broker.ts))
  sits between the agent's tool calls and the workspace. Edits (including
  `files_write_batch`, decided over every path it writes), `exec_run`, and the
  brokered reads `git_status`, `git_diff`, `git_log` and `github_read` are
  described as an action and decided by the
  same evaluator the Dashboard simulation uses. The revisions the run started
  under are pinned, so a policy edit or rollback stops it, and each call
  re-checks revocation (workflow state and workspace generation), the run's
  budget and the kill switch. Only `ALLOW` runs. For an agent tool call,
  `REQUIRE_APPROVAL` fails closed with `ACTION_REQUIRES_APPROVAL`; only the
  runner's own steps can wait for an owner approval (below). A refused call
  never reaches the workspace. An agent command is a structured `argv` or a
  shell string of plain tokens. The policy command scope matches an `argv`
  element by element, so one element holding a space or quote never forges
  several tokens, and the executor receives the analyzed array itself and
  runs it with no shell ([`brokered-exec.ts`](../apps/runner/src/agent-governance/brokered-exec.ts)).
  Any other shell string is refused as `COMMAND_UNSUPPORTED`; the broker never
  wraps a command in `sh -c`. An agent may set environment variables only from
  a closed allowlist ([`exec-env.ts`](../packages/contracts/src/exec-env.ts)),
  which a policy's `envKeys` scope can narrow but never widen. The gate denies
  a key that changes program, loader, shell or Git start-up (`PATH`,
  `NODE_OPTIONS`, `PYTHONPATH`, `BASH_ENV`, `LD_*`, `GIT_*` and the others
  listed there) or looks like a credential as `PLATFORM_ENV_FORBIDDEN`, and a
  key outside the effective list as `ENV_NOT_ALLOWED`. Only key names enter the
  action descriptor, its fingerprint and the receipt; values go to the
  executor alone and the runner's logs redact `env`. For a shell-form
  command the names of leading `NAME=value` assignments join those keys, so a
  policy that narrows `envKeys` governs them too; without such a list the
  command analysis keeps its own safe list for them. `PYTEST_ADDOPTS`
  can change what a test run executes, which adds nothing to the repository
  code the admitted test command already runs. `GOFLAGS` is held to an
  allowlist of build-tuning flags (`-mod`, `-tags`, `-trimpath`, `-buildvcs`,
  `-count`, `-p`, `-race`, `-v`, `-run`, `-timeout` and the few others in
  `exec-env.ts`) with no quoting; anything else is refused, because several
  `go` flags (`-ldflags` with `-extld`, `-gccgoflags`, `-toolexec`,
  `-vettool`, `-overlay`, `-modfile`) let a build run a program or read
  files outside the repository. Editing a lockfile or package
  manifest is a `package_install` action, not an `edit`. `github_read` runs in
  the runner with a read-scoped GitHub App credential and serves only the
  read-only actions; the agent's executor never receives the credential.
- **Project recipes run only what the owner reviewed.** `task_recipe` and an
  agent's `exec_run` with `recipe` run one of four named recipes as a fixed
  argv template (`npm run <name>` or `make <name>`,
  [`task-recipes.ts`](../packages/contracts/src/task-recipes.ts)). Detection
  ([`agent-governance/task-recipes.ts`](../apps/runner/src/agent-governance/task-recipes.ts))
  reads `package.json`, `.npmrc` and `Makefile` from the checkout root without
  following links and records each candidate only as a suggestion. It reads
  only committed content: it compares each file with its blob at `HEAD` by
  object ID (so index flags such as `--skip-worktree` cannot hide an edit) and
  refuses with `CONFLICT` while one differs. An `.npmrc` that is a link, too
  large or unreadable, or that sets a key changing what a reviewed script runs
  (`script-shell`, `shell`, `node-options`, `init-module`, `globalconfig`,
  `userconfig`, `prefix`, a workspace selection, `ignore-scripts` turned off
  and the others in `npmrcChangesExecution`), offers no `package.json` recipe,
  and a pinned one stops running. The check fails closed on any key it cannot
  resolve to one setting: keys are unquoted as npm's ini parser does and
  compared case-insensitively with `_` read as `-`, and a key with an
  environment reference (npm substitutes `${VAR}` in keys, from the
  environment the recipe runs with), a key outside plain config-name
  characters, or a `[section]` header also offers no recipe. `HEAD` is the workspace clone's commit, which
  repository code an agent ran may have made, so the dialog labels it that way
  instead of presenting it as the repository's own. The approval dialog shows
  the commit and what runs: the named
  script with its `pre`/`post` hooks, or the target's Makefile rules. The owner's
  approval on the Dashboard pins the exact argv and a SHA-256 digest of
  everything detection read that steers the command: the whole `scripts`
  object (a script can call another, and npm runs `pre`/`post` scripts) with
  `.npmrc` (`script-shell`, `node-options`), or the whole `Makefile`. A
  Makefile that includes another file, or sits beside a `GNUmakefile` or
  `makefile` that `make` would read first, offers no recipe, because the
  digest would not cover what runs. Every run re-detects the digest and
  compares it with the pin read at that moment, so any change to those files,
  or a revoke, falls back to approval; the agent never supplies the argv,
  `cwd` or digest. Approval is a compare-and-set against the latest detected
  candidate, audited as `task_recipe.approved`/`task_recipe.revoked`, available
  only through the BFF session with its CSRF header, and keyed by principal and
  lower-case GitHub `owner/name`. At the gate the recipe step comes after
  platform inspection, hard denies, the repository scope and mandatory
  approval, and an approved recipe skips only the command list: the class
  rule still applies after it, so a project or global rule that makes `test`
  need approval or the advisor keeps that verdict. Approving a recipe trusts
  the repository's scripts as they stand: the recipe still runs
  repository-controlled code in the same constrained executor as any command.
  The digest does not cover the files those scripts call (sources, test
  configs, `node_modules`), so an agent that can edit them changes what an
  approved recipe runs; pair recipes with a policy path scope that keeps
  agents out of those files.
- **A project offers a recipe only while the owner approves it.** Project
  defaults may list task recipes for preset agents, each pinned to the digest
  of the owner's approval; the Dashboard save, the spawn admission and every
  run re-check that pin, so a revoked or re-approved recipe fails closed at
  admission (`RECIPE_APPROVAL_REQUIRED`) and needs approval at run time. A
  caller may name only a recipe the project lists for the workspace
  repository; a run admitted with project recipes runs no other recipe
  without asking. Project recipes only restrict the owner's approvals and
  never grant one; a repository the project lists none for keeps the
  approvals alone. Pins are principal-scoped, so another principal's approval
  never counts and another principal's project is `NOT_FOUND`. The list
  lives in the project defaults document, written only through the BFF
  session with its CSRF header, and its digests are never returned over MCP.
- **The agent never publishes.** It stays on `network-none` with no Git or
  GitHub credential and is told not to commit. After it ends, the runner runs
  the rule's verify command (argv only, no shell), and only if it passes does
  the runner re-check the changed paths, commit, push a create-only
  `agent/<issue>-<id>` branch, and open a pull request against the rule's
  explicit base. It never merges, deploys, or pushes to an existing branch.
  When verification fails, nothing is committed and the staged diff is kept as
  a workspace artifact.
- **The runner trusts only what it reads itself.** The agent and the verify
  command run arbitrary code in the checkout, including its Git configuration,
  replace refs and grafts. The runner therefore never asks the worker's tools.
  Its own reads of HEAD and the changed paths run in a fresh, network-less,
  read-only helper container. Each read uses an allowlisted subcommand, an
  explicit Git directory and work tree, a clean environment, and `-c`
  overrides, so a checkout's `core.worktree`, `diff.relative`,
  `core.useReplaceRefs`, grafts, hooks, fsmonitor and pager cannot reshape it
  ([`apps/runner/src/agent-governance/coding-git.ts`](../apps/runner/src/agent-governance/coding-git.ts)).
  It refuses to stage unless HEAD is still the base (`HEAD_MOVED`), gates
  every changed path in bounded chunks, and refuses a listing it could not
  read completely (`PATHS_UNVERIFIABLE`). These checkout reads are defence in
  depth. The authoritative check runs on the transfer clone that the push
  sends from: the runner copies the checkout through the pack protocol (no
  shared object files or alternates), then the transfer helper reads the raw
  commit object and the paths it changes there, with replace objects and
  grafts off. The commit must have exactly one parent, the base. Its author and
  committer must be the runner's identity, and its message must be exactly the
  runner's message, which carries this run's `Cloud-Harness-Workflow`
  trailer (the worker commits with hooks off, so nothing may append to it). Every path it changes is gated again, and the listing must be
  complete. On a refusal (`COMMIT_UNVERIFIED`, `PATHS_UNVERIFIABLE` or
  `ACTION_DENIED:PATH_OUT_OF_SCOPE`) the clone is discarded and nothing is
  pushed ([`worker/git-transfer-helper.sh`](../worker/git-transfer-helper.sh),
  [`test/integration/coding-publish.docker.test.ts`](../test/integration/coding-publish.docker.test.ts)).
  When the transfer helper fails to stage or read the copy three attempts in a
  row, the run stops as `COMMIT_UNVERIFIED` instead of retrying until it times
  out; failures around the helper, such as a credential or the remote probe,
  are not counted. A branch that already holds another commit is never
  overwritten, and the run stops as `BRANCH_EXISTS`. The
  helper also overrides the settings through which a checkout's configuration
  would make Git run a command (hooks, fsmonitor, the alternate refs command).
  It does not serialise transfers, but the staged clone is mounted only into
  the helpers for this push, and read-only while it is inspected, so another
  transfer for the same workspace, such as an owner's concurrent `git_fetch`,
  cannot change it between the check and the push. The runner commits
  first and reads HEAD afterwards, so a process the agent left running could
  still substitute a commit in between. That commit would have to match all
  of the above, including the runner's message and identity, and only paths
  the policy allows can be published through it.
  The push names that commit by its id, never `HEAD`. A first attempt refuses
  a branch that already exists (`BRANCH_EXISTS`) instead of adopting it; only
  a replay of the run's own recorded commit step may reuse its branch. An
  existing pull request is adopted only when it comes from the same
  repository, the run's branch and the rule's base.
- **Concurrency is decided at admission.** The policy's `maxConcurrentRuns`
  counts the owner's coding runs in progress; a run over the limit waits in
  `STARTING` until a slot frees or the start window expires, rather than being
  admitted and stopped later.
- **Effects are recorded before they happen.** Each step writes a receipt in
  `coding_actions` (intent, dispatched, then applied, rejected, unknown or
  blocked) under an idempotency key, so a redelivery, a restart or a crash
  replays the step instead of repeating it. An answer lost after the effect is
  reconciled by reading the remote branch or pull request list; when GitHub
  cannot be read, the step stops as `EFFECT_UNKNOWN` and is never retried
  blindly. Receipts have no foreign key, so they stay readable after the
  workspace closes, and each one is joined to the agent's trace by an `action`
  span. A receipt stores the action's argv and paths as decided, unredacted,
  and the owner's Dashboard run page shows them; a verify command or path
  should therefore never carry a secret.
- **An approval lifts one held runner step, once.** With
  `AGENT_APPROVALS_ENABLED`, a runner step (verify, path checks, commit, push,
  opening the pull request) that the gate answers with `REQUIRE_APPROVAL`
  pauses the run as `WAITING_FOR_HUMAN` instead of failing it. The agent has
  already ended, the workspace is kept and its lease renewed for the wait, and
  the change is snapshotted as a diff artifact. One PENDING approval records
  the exact descriptor, its digest, the gate decision with the advisor's
  Decision Plane id, the policy revisions and the run's pause counter. Only the
  owning principal can decide it, through the Dashboard's Origin- and
  CSRF-checked route, and the decision must name the digest it was shown;
  exactly one approve or deny moves it out of PENDING. A changed digest or a
  later pause refuses the decision as `APPROVAL_STALE`. A workspace that is gone
  or was recreated ends the wait at once: the decision or the next sweeper pass
  expires the approval and fails the run as `APPROVAL_STALE`, notified and
  audited. Past its deadline (the smallest of `AGENT_APPROVAL_TTL_MINUTES`, the
  policy's approval TTL and the workspace lease, which must be readable: a run
  whose lease and hard deadline cannot be read does not wait, and retries the
  step instead) the approval expires and the run fails. On approval the run
  resumes and the step runs under a fresh idempotency key
  (`automation:<workflow>:resume:<approval>`), so a restart replays it at most
  once. The gate decides the step again when it runs: the approval lifts only
  `REQUIRE_APPROVAL`, only for the held step itself (its own step key) with
  that exact digest, and only while approvals are enabled, never a `DENY` such
  as a hard deny added since. It becomes CONSUMED when the step is admitted,
  also when the re-gate no longer required it; a replay of that same step
  after a restart may still use it, no other step can. The one exception is
  the push's repeat of a commit path check: the push gates the commit's paths
  again chunk by chunk and cannot wait, so the approval of the commit's check
  of a chunk covers the push's check of the same chunk with the identical
  digest in the same run.
- **An approval covers the change the owner reviewed, not just the action.**
  The pause binds the complete change: the SHA-256 of Git's raw listing of it,
  with the mode and full object id of every changed path, read by the runner's
  own inspection of the checkout (the staged working tree before the commit,
  the recorded commit against the base from the push on). An object id names
  a file's whole content, so the binding covers a change of any size, and a
  listing cut short at the inspection's output cap binds nothing: the run does
  not wait. The diff artifact only shows the change and is cut short at 1 MiB,
  which it then says; the listing is read before it, so a change made in
  between makes the approval stale instead of binding content the owner was
  not shown. Until the approved step is dispatched, every resumed pass
  recomputes the binding and compares it; an approved commit is compared once
  more on every attempt right after it stages the working tree and before it
  commits, as long as HEAD is still the base, so a retried attempt (for
  example after a failed branch checkout) is covered too. Anything that changed
  the checkout or the commit while the run waited or after the approval fails
  the run as `APPROVAL_STALE` before the step acts (nothing is committed,
  pushed or opened), and an unused approval is retired as EXPIRED with an
  `agent.approval.stale` audit entry. The commit itself, made or adopted from
  an earlier attempt, is compared as well before it is recorded, so content
  that a `pre_commit` lifecycle hook or a process still running in the
  executor staged after the last check of the working tree fails the run
  before anything is pushed (the commit stays local). The push and the pull
  request then name that commit by its id, so no window remains between the
  check and what is published. The bound diff artifact is shown cut short
  above 1 MiB with its line counts omitted; the file count and the binding
  always cover the whole change.
  Neither Jev nor any advisor answer can grant an approval; the advisor can
  only escalate. With the flag off, a held step fails as
  `ACTION_DENIED:APPROVALS_DISABLED` and the sweeper fails runs still waiting.
  Waiting time does not count against the run-time budget, and a waiting run
  still holds its concurrency slot and workspace
  ([`apps/runner/src/agent-governance/approval-service.ts`](../apps/runner/src/agent-governance/approval-service.ts),
  [`test/integration/hitl-approval-resume.test.ts`](../test/integration/hitl-approval-resume.test.ts)).
- **A held agent tool call asks once and parks the agent.** With
  `AGENT_APPROVALS_ENABLED`, a preset agent's tool call that the gate answers
  with `REQUIRE_APPROVAL` is refused with one PENDING agent approval and the
  `wait_for_approval` hint, unless a task recipe or package plan is the owner's
  way to allow it. The approval binds the agent's session lineage and
  `sha256(gate fingerprint ":" effect payload hash)`, so it covers exactly one
  described action with one exact payload; an approved match is consumed once,
  and a payload that no longer matches revokes it and refuses the call as
  `APPROVAL_STALE`. The gate decides the call again every time, and an approval
  never lifts a `DENY`. A top-level agent then parks: its model lease is
  revoked and its container removed, while the workspace stays alive until the
  approval's deadline. An approve starts one continuation on the same governed
  run with the parked agent's remaining budget; a deny, expiry, cancel or lost
  workspace fails it. `AGENT_APPROVAL_PARK_ENABLED=false` keeps the refusal and
  the approval but never parks
  ([ADR 0013](adr/0013-agent-approval-park-and-resume.md),
  [`apps/runner/src/agent-governance/agent-park.ts`](../apps/runner/src/agent-governance/agent-park.ts)).
- **Held file edits wait in a review bundle.** A file write or patch of a
  preset agent's interactive run that does not ship and that the gate holds
  for approval is staged in
  the runner's state database instead of asked for per call, and the agent
  continues. The staged bytes never reach the executor or the checkout before
  the owner approves. A `DENY`, a command and every other operation are never
  staged, and a ship or remediation run never stages. When the agent
  succeeds, the run waits on one bundle approval whose digest binds every
  entry's path, base hash, content hash, and the gate's input fingerprint and
  reason code for that entry. The fingerprint covers the entry's descriptor
  (action class, repository, path), not the policy revision. Only the Dashboard decides it, and no agent call
  can lift it. Approve checks that approvals are on and the workspace
  generation is unchanged, re-checks the digest, re-runs the live gate per
  entry (an `ALLOW` permits it; a hold is lifted only for the bound
  fingerprint and reason code) and checks each
  file is still at its base, then spends the approval once and writes exactly
  those bytes in one atomic batch; any drift writes nothing
  (`APPROVAL_STALE`). Files the bundle creates are written `createOnly`, so a
  file that appears at such a path before the write refuses the batch. Apply
  trusts that fence only when the executor echoes `createOnly: true` for each
  created entry; an executor older than the flag ignores it, and the run then
  fails closed as `APPROVAL_STALE` (audited `CREATE_ONLY_UNVERIFIED`) before
  anything is committed, although its write has landed. Deny discards the entries. The owner sees paths, line
  counts and, in the owner-only approval detail, one bounded line diff per
  entry: the runner redacts credential-shaped text in the whole diff before
  cutting it at a line boundary, never previews a credential-like path, and
  withholds a diff that is binary, whose base or staged text holds a
  private key anywhere (a PEM, OpenSSH, PGP or RFC 4716 marker line, a
  PuTTY key file header, a base64-encoded PEM or PuTTY key under any field name, or a JWK with a private `d`
  member), has no kept base, or exceeds the bundle's preview budget. A bare
  base64 key body with no marker or encoding prefix cannot be recognised, so
  such a file is previewed like any other
  ([`bundle-diff-preview.ts`](../apps/runner/src/agent-governance/bundle-diff-preview.ts)).
  The Dashboard renders it as text from its in-memory query cache, never
  browser storage. `AGENT_APPROVAL_DEFER_ENABLED=false` returns to per-call approvals
  ([ADR 0014](adr/0014-review-bundles-defer-to-finalize.md),
  [`apps/runner/src/agent-governance/deferred-bundle.ts`](../apps/runner/src/agent-governance/deferred-bundle.ts)).
- **Only the Dashboard decides.** The approval feed projects privilege grants,
  package plans, agent action approvals, owner-activation requests for
  MCP-created rules, recipes and model profiles, and broken authorizations into
  one principal-scoped list read at request time; items carry ids, kinds,
  states, digests and bounded server-written text, never command text, diffs,
  environment values or tokens. Only the owner's read of one agent action adds
  a detail: the command's argv with secret flags, URL credentials and
  token-shaped values redacted (at most 32 tokens of 200 characters), at most
  50 paths, the payload hash and line counts of a held edit, never its
  content. Lists and events never carry it. A decision goes only through the BFF's
  session-, Origin- and CSRF-checked `/api/v1/approvals` routes to the runner's
  internal channel, and must name the digest the owner was shown. No MCP tool
  or agent can decide; `operation_wait` and the
  `cloudharness.approval.*` events only observe
  ([`apps/runner/src/approval-feed/`](../apps/runner/src/approval-feed/),
  [`apps/api/src/dashboard-approvals-router.ts`](../apps/api/src/dashboard-approvals-router.ts)).
- **Approve & Remember writes the narrowest rule, confirmed.** Only an agent
  action approval held by a project mandatory approval, a project rule that
  requires approval, or a missing task-recipe pin can become a rule; a `DENY`,
  a global mandatory approval, a platform rule, a hard deny and an advisor
  escalation never can. The runner recomputes the change from the stored
  approval, never from the request. Its preview lists the policy change and the
  weakenings, and the decision must carry the preview's `expectedVersion` and
  `weakeningDigest`: a moved policy head is `CONFLICT` and a changed weakening
  list is `CONFIRMATION_REQUIRED`. The rule and the approval's decision are
  written in one savepoint, so either both land or neither does. The requesting
  run's pinned policy revision then moves to the remembered revision by a
  compare-and-set that applies only when the run still pins exactly the heads
  the change was computed from, for that agent generation, workspace and
  project; any other policy edit still stops a pinned run as `POLICY_STALE`.
  The same savepoint marks the approval `CONSUMED`, so it never lifts a later
  call, and approval listeners run only after the outermost commit. A workflow
  approval is never rememberable (`REMEMBER_NOT_ALLOWED`), and an `APPROVED`
  agent approval lifts a call only before its `expires_at`
  ([`apps/runner/src/approval-feed/approval-remember.ts`](../apps/runner/src/approval-feed/approval-remember.ts),
  [`apps/runner/test/approve-and-remember.test.ts`](../apps/runner/test/approve-and-remember.test.ts)).
- **Installs are lockfile-only and separate.** With
  `AGENT_CODING_PACKAGE_INSTALL_ENABLED`, a checkout's npm lockfile is admitted
  only if every entry is a registry tarball with a sha512 integrity from an
  allowed registry, and each package is a `package_install` action the policy
  must allow outright. A package that would need advisor clearance is refused,
  not cleared in bulk. One install receipt describes the lockfile with its
  package count and digest. `npm ci --ignore-scripts` runs once before the agent starts in a
  one-shot `dependency-access` container that mounts only the checkout and
  receives no secrets, Docker socket, tools or caches
  ([`apps/runner/src/agent-governance/install-executor.ts`](../apps/runner/src/agent-governance/install-executor.ts)).
  The workspace and the agent stay on `network-none`.
- **Owner-only workspace files are read as the workspace user.** The workspace
  tools write files owner-only as the executor user (UID 10001), so a runner
  that is neither root nor that user cannot open them. Recipe detection and
  `artifacts_snapshot` then read such a file through a one-shot helper that
  runs as UID 10001 with `--network none`, `--read-only`, `--cap-drop ALL` and
  `no-new-privileges`, mounts only that checkout read-only and a private stage
  beside it, and applies the runner's own checks: no link is followed, only a
  regular file within the size cap, the resolved path stays inside the
  checkout, and the opened inode is the one the path names. A file neither can
  read is `FORBIDDEN`, never `NOT_FOUND`. The `files_write` mode is unchanged
  ([`apps/runner/src/executor-file-reader.ts`](../apps/runner/src/executor-file-reader.ts),
  [`test/integration/executor-file-reader.docker.test.ts`](../test/integration/executor-file-reader.docker.test.ts)).

Residual risk: within what the policy allows, the agent can write any content
to allowed paths, and the verify command runs that content inside the executor.
A reviewer must read the pull request before merging; the executor isolation,
not the gate, contains what the code does when it runs. Evidence is
[`test/integration/coding-issue-to-pr.test.ts`](../test/integration/coding-issue-to-pr.test.ts)
and
[`test/integration/install-executor.docker.test.ts`](../test/integration/install-executor.docker.test.ts).

## Downstream MCP OAuth client

The gateway can also hold an OAuth grant for a downstream MCP server. This is
an **outbound** credential that Cloud Harness obtains and presents to a
third-party server; it is not the inbound Cloudflare Access Managed OAuth lane
that admits clients to Cloud Harness, and neither lane's tokens or
configuration reach the other. The [MCP gateway](mcp-gateway.md#downstream-oauth)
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
  [`apps/runner/src/mcp-oauth-store.ts`](../apps/runner/src/mcp-oauth-store.ts)
  and [`apps/api/src/mcp-gateway/oauth-provider.ts`](../apps/api/src/mcp-gateway/oauth-provider.ts).
  The `secrets:rekey` entry point re-encrypts these tables too; see
  [secret key rotation](operations.md#secret-key-rotation).
- **No token in any view.** Server views, the OAuth status projection,
  dashboard responses, traces, logs, and audit details carry no access token,
  refresh token, code, verifier, or client secret. Stored errors are scrubbed
  of credential-shaped values before persistence.
- **OAuth traffic is SSRF-hardened separately from MCP traffic.** Discovery,
  registration, token, and revocation requests go through
  [`apps/api/src/mcp-gateway/oauth-fetch.ts`](../apps/api/src/mcp-gateway/oauth-fetch.ts):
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
[`apps/runner/src/github-user-authorizer.ts`](../apps/runner/src/github-user-authorizer.ts)
and [`apps/runner/src/github-binding-service.ts`](../apps/runner/src/github-binding-service.ts).
The OAuth client secret follows the App key boundary: runner-only, blanked for
the API and enforced by
[`scripts/verify-compose-boundaries.mjs`](../scripts/verify-compose-boundaries.mjs).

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
[GitHub App private repositories](github-app-private-repositories.md#upgrade-notes-and-reclaiming-a-binding).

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
[`apps/runner/src/github-credential-fallback.ts`](../apps/runner/src/github-credential-fallback.ts)
and
[`apps/runner/test/github-credential-fallback.test.ts`](../apps/runner/test/github-credential-fallback.test.ts).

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
[`apps/runner/src/github-user-authorization-service.ts`](../apps/runner/src/github-user-authorization-service.ts),
[`apps/runner/src/github-user-authorization-store.ts`](../apps/runner/src/github-user-authorization-store.ts),
[`apps/runner/src/github-user-authorizer.ts`](../apps/runner/src/github-user-authorizer.ts),
[`apps/runner/src/github-user-lane.ts`](../apps/runner/src/github-user-lane.ts),
and the selection in
[`apps/runner/src/workspace-service.ts`](../apps/runner/src/workspace-service.ts).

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
[`apps/runner/src/workspace-repositories.ts`](../apps/runner/src/workspace-repositories.ts)
and [`apps/runner/src/workspace-service.ts`](../apps/runner/src/workspace-service.ts);
the reserved prefixes by
[`packages/contracts/src/secret-policy.ts`](../packages/contracts/src/secret-policy.ts).
The decision record is
[ADR 0009](adr/0009-multi-repository-workspaces.md).

### Brokered GitHub actions

Authenticated GitHub operations (`pr_list`, `pr_view`, `pr_create`, `pr_update`, `pr_comment`, `pr_review_threads`, the review, reviewer, draft/ready, and merge actions listed in `docs/mcp-api.md`, `issue_list`, `issue_view`, `issue_create`, `issue_comment`, `issue_comment_update`, `label_create`, `issue_labels_add`, `issue_labels_remove`, `issue_update`, `issue_publish`) are executed through the `github_action` tool using an ephemeral helper container (`worker/gh-helper.sh`). Action-scoped tokens (`pull_requests: read|write`, `issues: read|write`, each also carrying `contents: read`) are minted by the runner from the trusted GitHub App installation, or resolved from the principal's GitHub user authorization or the operator fallback described above when no App token is available, and passed exclusively via `stdin`. A GitHub user token is not narrowed to an action scope: it carries the person's own permissions, and GitHub decides what the action may do. `pr_merge` and `pr_auto_merge_enable` additionally mint `contents: write`, and are refused with `GITHUB_PERMISSION_MISSING` naming both scopes when the token GitHub reports lacks it; they never widen any other action. Issue actions that take a number (`issue_view`, `issue_comment`, `issue_update`, `issue_labels_add`, `issue_labels_remove`, `issue_publish`) also ask for `pull_requests` at the same level, because every pull request is also an issue and `gh` resolves the number through `issueOrPullRequest`, which GitHub refuses for a pull request without that permission. That scope is optional: when the installation does not grant it, the runner mints the issues-only token instead, and GitHub's refusal on a pull request number (`Resource not accessible by integration`) is reported as `GITHUB_PERMISSION_MISSING` naming `pull_requests` and the matching `pr_*` action. The accompanying `contents: read` is required for the action to work at all: `gh` resolves repository metadata (such as `defaultBranchRef`) over the GraphQL API, and GitHub refuses those fields for a token narrowed to the action scope alone. The helper container runs read-only with dropped capabilities, and is forcibly removed on all exit paths in a `try/finally` block. The credential reaches the helper only over `stdin`: `gh-helper.sh` reads it and exports `GH_TOKEN` inside the helper process, so it is in that process's environment for the length of the call. It is never in the executor, the container's launch environment, `docker inspect`, the workspace filesystem or environment, a client result, or an audit payload.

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
[`apps/runner/src/github-repository-creator.ts`](../apps/runner/src/github-repository-creator.ts),
with evidence in
[`apps/runner/test/github-repository-creator.test.ts`](../apps/runner/test/github-repository-creator.test.ts).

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
[`apps/runner/src/github-repository-lister.ts`](../apps/runner/src/github-repository-lister.ts).

All write mutations and token authorization denials emit auditable events (`github_action.<action>`) into `audit_events` recording principal, repository, target entity numbers, success status, and structured error codes without storing token secrets or unbounded request payloads. Helper execution failures are classified into structured, typed error codes (`GITHUB_RATE_LIMITED` with retryAfterMs, `GITHUB_PERMISSION_MISSING`, `INVALID_PULL_REQUEST_BASE`, `GITHUB_ACTION_FAILED`, and the review/merge codes documented in `docs/mcp-api.md`) to provide deterministic machine-readable recovery semantics for autonomous agents.

### Three-zone storage and toolchain isolation

Executors operate across three partitioned storage zones:

1. **Zone A (Secrets & Session Config)**: `/tmp/cloud-harness-home` backed by RAM tmpfs (`128MB`), containing ephemeral configurations, temporary tokens, and tool cache metadata. Destroyed on container exit and cannot be committed into Git.
2. **Zone B (User-Space Toolchains & Caches)**: `/opt/user-tools` and `/var/cache/harness` mounted from runner-managed job paths with UID `10001:10001` ownership and mode `0755`. Accommodates global user-space toolchain installations (`npm -g`, `bun`, `uv`, `pnpm`, `wrangler`) without requiring root.
3. **Zone C (Git Repository)**: `/workspace` containing the clean repository working tree.

Workspace disk usage metering calculates the combined footprint of all three persistent zones against `maxWorkspaceBytes`.

### Skill tiers and execution isolation

Skills are resolved across four deterministic precedence tiers (`built-in > owner > workspace > repository`):

1. **Built-in & Owner Tiers (`/opt/cloud-harness/skills:ro`, `/opt/cloud-harness/owner-skills:ro`)**: Mounted read-only (`:ro`) at the container boundary. Because they reside on immutable host mounts, processes within the executor (including any process running as UID 10001) cannot modify these skill files.
2. **Workspace & Repository Tiers (`/workspace/.cloud-harness/skills`, `/workspace/.agents/skills`)**: Reside on the mutable working tree volume. Execution creates an isolated snapshot under `/tmp/cloud-harness-exec/<runId>` and validates the full-tree bundle digest and script SHA before invocation to prevent unintentional concurrent filesystem race conditions. Within the single-tenant container boundary, all processes share UID 10001; users requiring kernel-enforced mount immutability should install skills into the `owner` scope. A skill revision that carries instructions but no scripts is refused with `NO_EXECUTABLE_ASSETS` rather than a generic miss, because the revision exists and simply has nothing to run. Where those bytes execute is a deliberate choice, not an accident: the script runs in a disposable helper container launched through `runPrivilegedEphemeralExec`, which is gated on an owner privilege grant. The grant binds every input that reaches the helper container: the skill name, script, and expected digest, plus the provenance `source`, a non-default `timeoutMs`, and the script `args` whenever the caller supplies them, so the owner approves exactly the run that will execute and a retry with different arguments, source, or timeout is refused with `FORBIDDEN` without consuming the grant (`skillRunGrantDescriptor` in `apps/runner/src/workspace-service.ts` owns the descriptor). Without a grant the runner returns `PRIVILEGE_APPROVAL_REQUIRED` naming the grant it needs, and it never falls back to running the script locally, so a caller cannot read a stronger isolation guarantee into the result than the run actually had. The response reports `executionMode: 'helper-container'`. The helper container reuses the worker's one-shot entry point, so the isolated snapshot, the full-tree bundle digest, and the script SHA checks described here still happen before the script is invoked; only the process that finally runs it moves into a container of its own.

### Skills served over MCP

The [Skills over MCP extension](mcp-api.md#skills-over-mcp-extension) is a
read-only distribution channel, not an execution or approval path:

- **Owner scoping.** The API forwards only the authenticated principal, and the
  runner reads owner skills through a store query scoped to that principal, so
  another principal's library is never a candidate. Unauthenticated requests
  are refused before reaching the runner. Built-in skills are served to every
  authenticated principal, as they are mounted into every executor.
- **Workspace binding.** Workspace and repository skills are served only on
  the workspace-bound endpoint, and only from the one workspace it names. The
  runner re-authorizes that workspace on every call by an owner-scoped lookup
  of its explicit id, never the caller's implicit "active" workspace, and
  requires it to be `ACTIVE` with an unexpired lease. Missing, foreign, and
  ended workspaces get one identical error, so the endpoint does not reveal
  whether another principal's workspace exists, and access stops on the next
  call after a close or expiry; a call already in progress is not interrupted.
  A URI naming another workspace is refused.
- **Repository-controlled bytes.** Workspace and repository skills are read
  from a checkout the executor can rewrite at any moment, so they are treated
  as hostile input: a skill root or skill reached through a symlink is
  ignored, and every directory and file is opened without following a final
  link and then checked, through the kernel's record of the open descriptor
  (`/proc/self/fd`), to be exactly its canonical path inside the checkout, so
  a parent directory swapped for a link during the walk cannot redirect a
  read; directory entries are read through the verified descriptor. Where that
  check is unavailable these tiers serve nothing. A skill is keyed by its
  directory name, which must match its frontmatter `name`, only the first 60
  directories of each root are considered, only a bounded head of each
  `SKILL.md` is parsed, and the same file-count, size, depth, and URI bounds
  apply. These manifests are never cached, and a read whose bytes differ from
  a manifest built in the same call is refused as stale instead of answered.
- **Untrusted content.** Served frontmatter and files are passed through
  verbatim. Owner and imported skills are owner- or third-party-authored text,
  and repository skills are whatever the checked-out repository contains, so
  hosts and agents must treat them as untrusted input. Digests prove
  consistency with the manifest, not trust in the content.
- **Verified reads.** Manifests are hashed from the bytes on disk on every
  call, files are opened without following symlinks, and a read whose bytes no
  longer match the manifest fails instead of returning them. A skill containing
  a symlink or special file is not served at all, so a published manifest
  always describes the whole directory. Filesystem errors are reported without
  host paths.
- **No activation.** Reading a skill never loads it into a workspace or runs a
  script. `skills_run` keeps its own bundle-digest pin and privilege grant.

Dashboard ZIP import publishes each skill's whole directory, so scripts and
assets become owner-tier content and the revision records whether it carries
executable assets. The importer refuses archives with symlink or special-file
entries, ignores platform metadata and files outside a skill directory, and
rejects a single skill over the served per-skill bounds with a per-item
`LIMIT_EXCEEDED` result instead of publishing it partially. The executable
owner is [`apps/runner/src/skill-archive.ts`](../apps/runner/src/skill-archive.ts).

### MCP Apps views

The [workspace explorer](mcp-api.md#mcp-apps-workspace-explorer) is an inline
view the host renders in its own sandboxed frame. It adds no authority:

- **No credentials in the view.** The server-bundled HTML carries no token,
  key, signed URL, or session state, and declares no network allowances, so it
  cannot reach the API or anything else directly.
- **Existing authorization only.** Every read is an ordinary `tools/call`
  relayed by the host and authorized like a direct model call: the principal
  comes from the MCP session and the runner re-checks workspace ownership,
  lifecycle, and any `repositoryId`. The workspace-bound endpoint's binding
  scopes only the Skills extension: it is the render tool's default workspace,
  but it does not confine the view's reads, which reach any workspace the
  principal owns, exactly as the model's own calls do. The render tool resolves
  its workspace through `workspace_status`, so a foreign workspace is
  indistinguishable from a missing one.
- **Read-only allowlist.** The view calls only inspection tools; execution,
  writes, deletion, Git transfer, lifecycle changes, and gateway proxying are
  out of its reach. This list constrains the shipped view, not the host, which
  can already call any tool the session may call.
- **Hostile content.** Repository files, diffs, task output, and messages are
  rendered as text only, from a fixed element and attribute allowlist.
- **CSP.** The host-enforced policy from `_meta.ui.csp` (every allowlist empty)
  is the view's only Content Security Policy. The document sets none of its
  own, because hosts inject bridge scripts into it that a hash-pinned
  `script-src` would block; a build-time check keeps `</` and `<!--` out of the
  inline script so content cannot end the script element.

### Tool profiles, prompts, context resources, and remediation

These [MCP surfaces](mcp-api.md#tool-profiles) change what a client sees, never
what it may do:

- **Profiles are presentation.** `?profile=core` shortens `tools/list`; every
  registered tool stays callable by name, and authentication, scopes, the
  automation switch, and the runner's own checks run at `tools/call` exactly as
  under `full`. The API sets the profile from the validated query after
  authentication, so a client cannot change it mid-session, and an unknown or
  repeated value is refused rather than widened.
- **Prompts grant nothing.** A prompt returns fixed server text around
  bounded, shape-checked string arguments and calls no tool.
- **Context resources reuse the tool path.** A `cloudharness://` resource read
  is a bounded, allowlisted projection of `workspace_status`, `git_status`,
  `git_diff`, and `agent_list` issued through the session's principal-bound
  runner call. Ownership is checked first, and a foreign workspace, an unknown
  one, and an unauthenticated session all read as the same not found, with no
  runner text echoed. Budgets, usage, free-form terminal reasons, owner IDs,
  and capability details stay out of the projection.
- **Remediation is server text.** `error.remediation` is built from the error
  code, the tool name, schema-checked identifiers in the input, and fixed
  summaries; it never repeats the error message. `dashboardUrl` is a relative
  path on the harness origin from a fixed allowlist the schema enforces,
  emitted only where the instance serves the Dashboard and never to a managed
  API-key session (decided from the server-set key id, not caller input), so
  it can carry no ID, token, or host.
- **Prompts are remote only.** Local stdio and local HTTP servers advertise
  neither prompts nor context resources.

### Privileged execution and operator approval grants

Standard executors strictly preserve `--read-only`, `--cap-drop ALL`, `--security-opt no-new-privileges`, and user `10001:10001`. Sudo/root execution is treated as an explicit owner-approved threat model weakening (as unrestricted executor egress would be; no raw `bridge` profile is selectable).

When `exec_run` is invoked with `privileged: true`:

1. Privileged execution is supported in `cloudflare-access` mode (where the operator dashboard is authenticated via Cloudflare Access) and is disabled in `owner-bearer` and `oidc` modes, which have no operator dashboard, to prevent self-approval.
2. In `cloudflare-access` mode, an unapproved request is rejected with `PRIVILEGE_APPROVAL_REQUIRED` and returns a single-use `grantId` bound to the command and working directory with a 60-second TTL.
3. The operator must explicitly approve the grant via the authenticated Dashboard BFF API (`POST /api/v1/privilege-grants/:grantId/approve`). MCP clients cannot self-approve.
4. The caller provides the `approvalGrantToken`. The runner validates the grant and command/cwd hash, atomically consumes it (single-use), and executes the command in an isolated ephemeral container with `try/finally` cleanup. The standard executor container remains permanently hardened and unmodified.

`skills_run` uses the same grant store, bound to the skill name, script and
expected bundle digest. The workspace cockpit's Automation tab completes it in
one owner action: the BFF answers an ungranted run with HTTP 428 carrying only
the grant id and expiry (`sendRunnerResponse` in
[`apps/api/src/dashboard-response.ts`](../apps/api/src/dashboard-response.ts)),
the owner confirms the named skill, script and digest, and the page approves the
grant and retries with it. The grant id lives only in that confirm action's
closure: never in browser storage, the URL, or a query cache. In the React
Dashboard that closure is `pendingSkillGrant` in
[`apps/dashboard/src/features/workspace-cockpit/skill-run-grant.ts`](../apps/dashboard/src/features/workspace-cockpit/skill-run-grant.ts),
which retries the frozen first request unchanged and rejects a grant still waiting
when the dialog closes or the tab unmounts. A script that exits
non-zero is answered with HTTP 422 carrying the same bounded, redacted projection
as a successful run, never the runner's error text; other execution failures stay
generic server errors. A skill-run grant record persists its request descriptor
in runner state and shows it to the owner on the Approvals page, so `skills_run`
arguments, which that descriptor names, must never carry secrets.

The Dashboard Approvals page lists grants in every state the runner returns,
labelled with their real status, and offers Approve and Reject only for an
unexpired pending grant; only those count toward the rail badge. A decided,
consumed, or expired grant is shown without actions, so the page never invites
a decision the runner would refuse. The owner is `grantIsActionable` in
[`apps/api/dashboard/dashboard-render.js`](../apps/api/dashboard/dashboard-render.js).

The `bash` tool has no privileged path: its `workspace` target delegates to
unprivileged `exec_run`, and privileged commands stay on `exec_run` with the
grant flow above. Its `toolbox` target, off unless the operator sets
`PACKAGES_ENABLED=true`, runs each command in a fresh executor-image container
with the same hardening flags, `--network none`, no mounts, no secrets, and no
Docker socket. The container is created before it is started, so it exists by
name before any stop decision; on exit, timeout, output bound, or abort the
runner removes it by that exact name and retries for about 10 seconds until
Docker reports it gone. Two backstops cover a runner that dies or a removal
that keeps failing: an in-container `timeout` deadline slightly beyond the
caller's timeout, and the periodic reaper, which removes this instance's
toolbox-labelled containers older than the longest command timeout plus a
margin. `TOOLBOX_MAX_CONCURRENT` caps how many toolbox containers run at once,
so toolbox calls cannot take more than that many executor-sized memory, CPU,
and pid budgets from the host. The
executable owner is
[`apps/runner/src/toolbox-runner.ts`](../apps/runner/src/toolbox-runner.ts),
with evidence in
[`test/integration/bash-toolbox.docker.test.ts`](../test/integration/bash-toolbox.docker.test.ts).

The public contract fixes remote transfers to `origin`, permits only branch
push refspecs, rejects raw deletion refspecs, and permits force and deletion only
through a lease: an expected object ID (compare-and-swap or delete-if-match) or
an expected-absent create. Policy refusals from the remote (`[remote rejected]`)
are reported as non-retryable `FORBIDDEN`, never as a transport failure. Private clone/fetch/pull require GitHub App Contents read
access, or the operator fallback above; push requires Contents read and write
access, or the operator fallback above. Each transfer helper mounts only its own
transfer repository and, when its mode needs it, the checkout: never the whole
workspace directory. A command the repository configures that Git runs during an
import or a stage therefore cannot reach another transfer's repository, so
nothing can rewrite a staged push clone between its stage and its push. The
checkout is read-only while it is staged, the staged clone is read-only while it
is inspected, and the fetched transfer repository is read-only while it is
imported. The checkout is always bound from its tree root,
never a scoped `repos/<alias>` path: the executor can replace that path with a
symlink, and Docker would follow it on the host, while the helper resolves it
inside its own mounts. Because the checkout and the staged clone are separate
mounts, staging copies objects instead of hardlinking them, so the resumed
executor cannot edit a staged object in place; the copy is the cost of that. The executable boundary
and its evidence are
[`apps/runner/src/workspace-service.ts`](../apps/runner/src/workspace-service.ts),
[`worker/git-transfer-helper.sh`](../worker/git-transfer-helper.sh),
[`apps/runner/test/git-transfer-leak.test.ts`](../apps/runner/test/git-transfer-leak.test.ts),
and
[`test/integration/git-transfer-helper.docker.test.ts`](../test/integration/git-transfer-helper.docker.test.ts).
Live private-repository verification remains owner-supplied evidence.

### Secrets management and ingest-time stream redaction

Cloud Harness provides credential management partitioned by scope, lifecycle, and encryption boundaries:

1. **Secret Scopes and Precedence:**
   - **Global Secrets:** Active global runtime secrets are bound to the authenticated principal identity and automatically inherited by every remote Docker workspace created by that principal.
   - **Environment Secrets:** Scoped to a specific project environment. Injected only when the client explicitly provides both `environmentId` and `confirmEnvironmentInjection: true` in `workspace_open`.
   - **Precedence Rule:** When a key collision occurs, environment secrets override global secrets with the same name.
   - **Local Stdio Limitation:** Retained secret discovery and injection are unsupported in local stdio workspaces.

2. **Purpose Classification:**
   - Secrets have a `purpose` attribute (`runtime` vs `provisioning`). Only `runtime` secrets are injected into executor container environments; `provisioning` secrets are excluded from runtime container injection.

3. **Encryption at Rest & Write-Only Boundary:**
   - Secret values are write-only through the authenticated, CSRF-protected Dashboard BFF API.
   - Submitted values are encrypted at rest using AES-256-GCM via the versioned runner keyring (`SECRET_KEYRING_FILE`). Ciphertext is stored in SQLite (`secret_versions`, `global_secret_versions`, `workspace_secret_snapshots`, `workspace_secret_snapshot_headers`).
   - Neither the browser dashboard nor MCP tools (`secrets_list`) ever return secret values or ciphertext.
   - During executor creation, runtime secrets are briefly written to an ephemeral mode-0600 host environment file for Docker creation and immediately removed.

4. **GitHub Credential Injection (Explicit Owner-Approved Weakening):**
   - `GH_TOKEN` and `GITHUB_TOKEN` are accepted secret names, unlike every other control-plane, GitHub App, and toolchain name, so an operator can authenticate the executor's bundled `gh` CLI without an interactive login.
   - Because they are ordinary runtime secrets, they are also inherited by every remote workspace of that principal (global scope) or by the selected project environment, and any process in the executor can read them. This is the only harness-supported path that places a repository credential inside an executor environment, and it is an operator opt-in rather than a default: no secret exists unless the operator creates one. (The [native subscription login exception](#native-subscription-login-the-second-owner-opt-in-credential-exception) places a provider login in an agent container, never in an executor.)
   - Egress is the shipped default, so a credential readable by repository-controlled code is exfiltratable by that code. Mitigate by using a fine-grained token limited to the repositories the workspace needs, or by switching the instance default or the individual workspace back to `network-none`.
   - `GITHUB_APP_*`, `RUNNER_*`, `ACCESS_*`, `CF_*`, `CLOUDFLARE_*`, `HARNESS_*`, `CH_*`, `DOCKER_*`, `XDG_*`, `NPM_*`, `UV_*`, `BUN_*`, `PNPM_*`, `GIT_*`, and `LD_*` names remain reserved and are rejected at both the dashboard and runner boundaries.

5. **Ingest-Time Stream Redaction (Defense-in-Depth):**
   - Secret values meeting the minimum length threshold (≥ 4 UTF-8 bytes) are compiled into the runner's streaming redactor.
   - Streaming task, shell, and session stdout/stderr chunks are sanitized—including matches spanning stream chunk boundaries—before retained memory buffering, preserving monotonic byte cursor offsets. Synchronous `exec_run` command outputs and worker error messages are sanitized after capture before return.
   - Redaction is defense-in-depth: it targets exact raw byte matches and does not match transformed, encoded (e.g., base64 or hex), hashed, or partial secret derivatives. Repository code and commands must not deliberately echo secret material.

Repository-manifest deployments are named commands, not a secret broker. They
execute with the same unprivileged executor environment and network mode as
other repository commands; the harness does not inject host or deployment
credentials. Their manifest parsing and execution owner is
[`worker/harness-worker.mjs`](../worker/harness-worker.mjs).

### Dashboard Terminal

The Dashboard Terminal gives the operator an interactive PTY without adding a
new place where commands run. The decision and its rejected alternatives are
recorded in
[ADR 0003](adr/0003-terminal-bash-and-managed-toolbox.md); this section records
the boundary it keeps.

- **Same executor, no new authority.** The runner opens the PTY through the
  Docker Engine API exec call on the socket it already holds, inside the
  workspace's existing hardened executor, as uid 10001. Nothing runs in the
  API, the runner, or on the host, and the executor gains no capability, mount,
  or credential. Because the exec needs the Engine API directly, terminals
  require a unix `DOCKER_HOST`; any other value makes them unavailable rather
  than falling back to another transport. Owner:
  [`apps/runner/src/docker-pty.ts`](../apps/runner/src/docker-pty.ts).
- **Dashboard-only, re-authorized per call.** Terminal operations are internal
  runner operations, not MCP tools; agents keep `shell_*` and `sessions_*`. The
  browser reaches them only through the dashboard BFF, under the same session
  principal, Origin, and CSRF checks as every other dashboard mutation, and
  request bodies cannot name a workspace, terminal, or principal. The runner
  re-checks that the workspace is owned and active on every call. Owners:
  [`packages/contracts/src/terminal-schemas.ts`](../packages/contracts/src/terminal-schemas.ts),
  [`apps/api/src/dashboard-terminal-router.ts`](../apps/api/src/dashboard-terminal-router.ts),
  and the `terminal_*` dispatch in `executeInternal` of
  [`apps/runner/src/workspace-service.ts`](../apps/runner/src/workspace-service.ts).
- **Bounded in memory.** A per-workspace terminal limit, an idle timeout, a
  maximum lifetime, an input size cap with backpressure, and a retained output
  window addressed by absolute cursors bound what one browser can hold open.
  A reader that fell behind is told how many bytes it missed instead of
  receiving a silently incomplete screen. Long-poll reads are capped and end
  when the browser disconnects, so an abandoned tab does not park a runner
  wait. Limits are configured as described in
  [configuration](configuration.md#dashboard-terminal) and enforced in
  [`apps/runner/src/operation-manager.ts`](../apps/runner/src/operation-manager.ts).
- **Redaction and audit.** PTY output passes through the workspace's streaming
  secret redactor before it is retained, so an injected secret value is neither
  kept nor sent to the browser; the redaction limits in the previous section
  still apply. The audit log records only `terminal.opened` and
  `terminal.closed` with lifecycle metadata (status, end reason, exit code);
  keystrokes and output are never audited, and the PTY transport never logs
  payloads.
- **No resumption.** PTYs live in runner memory. A runner restart forgets
  them, the dashboard reports them as lost, and nothing is resumed. Close ends
  the whole PTY session, including job-control children.
- **Browser posture.** The emulator is the vendored `@xterm/xterm` and
  `@xterm/addon-fit`, served same-origin from an explicit allow-list in
  [`apps/api/src/dashboard-assets.ts`](../apps/api/src/dashboard-assets.ts)
  from the pinned dependency, never from a CDN. The legacy dashboard CSP is
  unchanged.
  xterm writes styles from script, which `style-src 'self'` blocks, so
  [`apps/api/dashboard/dashboard-terminal.js`](../apps/api/dashboard/dashboard-terminal.js)
  installs a CSSOM adapter that turns script-created `<style>` elements and
  `style` attributes into constructed stylesheets and `style.cssText`.
  Markup-delivered styles stay blocked and no nonce or `'unsafe-inline'` is
  introduced. The asset confinement is asserted by
  [`apps/api/test/dashboard-ui-contract.test.ts`](../apps/api/test/dashboard-ui-contract.test.ts).

### Dashboard 2.0 React shell

The React Dashboard ([ADR 0005](adr/0005-dashboard-react-rewrite.md)) is served
by the API under `/dashboard`, behind the same Host, Origin, Access, and CSRF
boundary as the legacy shell; it adds no route outside `/dashboard` and no host
mount. Its CSP differs from the legacy one in exactly two directives:

- **Per-response style nonce.** Every shell response carries a fresh random
  nonce in `style-src 'self' 'nonce-…'`, because Radix and the router inject
  runtime `<style>` elements that `style-src 'self'` alone would block. The
  nonce applies only to styles: `script-src` stays `'self'` with no nonce, no
  hash, and no `'unsafe-inline'`, and the shell is `no-store` so a nonce is
  never replayed from a cache.
- **`font-src 'self'`.** Geist is self-hosted from hashed same-origin assets;
  no external font or CDN host is allowed.

Both are built by `reactShellContentSecurityPolicy` in
[`apps/api/src/dashboard-security.ts`](../apps/api/src/dashboard-security.ts)
and applied in
[`apps/api/src/dashboard-react-assets.ts`](../apps/api/src/dashboard-react-assets.ts),
which serves only files named by the startup-validated Vite manifest, renders
the HTTP-only theme cookie from a fixed set of values, and answers unknown
Dashboard navigations with a 404 shell. The `?ui=react|legacy` canary sets the
`ch-dashboard-ui` cookie (`Path=/dashboard; HttpOnly; Secure; SameSite=Lax`, so the
pin survives the cross-site Access sign-in redirect and links from other sites)
and redirects to the same Dashboard path, never off it. A cross-site GET can
set that cookie, but it only selects which first-party UI an operator sees after
Access; it grants no authority and carries no data, so the impact is low and
`?ui=legacy` reverses it. The assertions live in
[`apps/api/test/dashboard-react-shell.test.ts`](../apps/api/test/dashboard-react-shell.test.ts).

Secret handling in the React pages follows the same write-only rule as the
legacy shell, with these client-side guarantees:

- **Write-only fields live only in the open form.** Secret values and provider
  keys are typed into masked inputs and held only in that dialog's in-memory
  form state (the model profile wizard keeps its key in an uncontrolled input
  outside wizard state). Secret value and key fields are emptied when the
  request is sent, and every field resets when the dialog closes; values never
  reach drafts, the query cache, browser storage or logs, and a failed save
  asks for the value again. MCP server headers differ by mode: a literal header
  value is not a secret, so the BFF returns it and the edit dialog prefills it
  (masked); a secret-reference header names a global secret, whose value is
  write-only and never sent to the page.
- **The one-time API key reveal is component state only.** The `POST /api-keys`
  response is not cached, and the plaintext is dropped on dismiss, on any
  navigation (router or link click), on `pagehide`, when the session ends, and
  on unmount; a reveal is refused once the session has ended
  ([`apps/dashboard/src/lib/one-time-reveal.ts`](../apps/dashboard/src/lib/one-time-reveal.ts)).
- **Wizard restore is allowlisted and session-scoped.** A multi-step wizard may
  keep its step and non-secret choices in `sessionStorage` (prefix
  `ch-dashboard-restore:`) so a reload does not lose progress. Each wizard
  rebuilds that entry from an allowlist on both write and read, so an injected
  key is neither restored nor written back, and the entry is removed on cancel
  and save ([`apps/dashboard/src/lib/restorable-state.ts`](../apps/dashboard/src/lib/restorable-state.ts),
  `parseStoredWizard` in
  [`apps/dashboard/src/features/models/models-wizard-state.ts`](../apps/dashboard/src/features/models/models-wizard-state.ts)).
  The secret fields themselves are never part of a draft (ADR 0005), and a
  custom upstream URL is dropped from it when it does not parse or carries user
  info, a query or a fragment, where a pasted credential would sit. Dialogs
  that take secret values have no draft at all.
  The open-workspace wizard applies the same URL filter to the repository URL
  and also keeps its pending launch's `idempotencyKey`, a non-secret dedupe
  token, beside a SHA-256 digest of the request (never the request itself), so a
  reload after a lost answer replays the same intent instead of opening a second
  workspace. The wizard refuses a repository URL with user info, a query or a
  fragment before anything is sent
  ([`open-workspace-model.ts`](../apps/dashboard/src/features/workspaces/open-workspace-model.ts)).
  The cockpit deploy wizard keeps only the chosen target name; deployment,
  skill and hook output stays in component state.
- **Writes use the unchanged BFF boundary.** Every mutation sends the session
  cookie and the in-memory CSRF token; a `session_ended` 401 bootstraps a new
  session and retries once, anything else surfaces the sign-in path. The
  embedded assistant's writes take the same path
  ([`widget-host-setup.ts`](../apps/dashboard/src/features/assistant/widget-host-setup.ts)),
  so it recovers after an API restart without a reload. Fences
  (`expectedGeneration`, plan digests) are sent exactly as the legacy shell
  sends them, and a 409 reloads the latest version instead of retrying.

[`apps/dashboard/e2e/bff-write-security.spec.ts`](../apps/dashboard/e2e/bff-write-security.spec.ts)
proves the CSRF, Origin and expired-session paths against the real in-process
BFF, and
[`one-time-reveal.spec.ts`](../apps/dashboard/e2e/one-time-reveal.spec.ts) and
[`write-paths.spec.ts`](../apps/dashboard/e2e/write-paths.spec.ts) check that
no secret reaches the DOM, form values, Web Storage, IndexedDB, Cache Storage,
cookies, the console or any read response. That the TanStack Query cache never
holds a one-time reveal is asserted at unit level
([`one-time-reveal.test.tsx`](../apps/dashboard/src/lib/one-time-reveal.test.tsx)),
because the in-memory cache is not reachable from the page.

### Dashboard path ids are authoritative

A Dashboard BFF mutation acts on the resource its URL names. When a JSON body
repeats a path id (`workspaceId`, `environmentId`, `name`, `skillId`, and so
on) with a different value, the request is refused with
`400 path_id_mismatch` before the runner is called. A body that repeats the
same value is accepted, and the path value is always the one forwarded. This
keeps page actions built by the Dewee agent, and any other client, from aiming
a route at a different resource than the one it called. The owner is
[`apps/api/src/dashboard-path-ids.ts`](../apps/api/src/dashboard-path-ids.ts).
The per-route regression table is
[`apps/api/test/dashboard-path-id-authority.test.ts`](../apps/api/test/dashboard-path-id-authority.test.ts).

### Dashboard webchat (Dewee)

The Dashboard webchat ([ADR 0005](adr/0005-dashboard-react-rewrite.md)) talks
to a Dewee agent through a BFF under `/dashboard/api/v1/dewee/`
([`apps/api/src/dashboard-dewee-router.ts`](../apps/api/src/dashboard-dewee-router.ts)).

**Request boundary.** The BFF runs behind the same boundary as every
Dashboard BFF route:

- the Access assertion, the dashboard principal, Host and Origin checks, the
  CSRF header on POST, and the shared per-principal limit;
- its own tighter per-operator budget: sessions, chat turns and history reads
  per minute, plus at most two concurrent streams.

The widget's "visitor" is the signed-in operator. The visitor id is an HMAC of
the Access issuer and subject under `DEWEE_WEBCHAT_SECRET`, so a visitor token
opens only that operator's own conversations. A token minted for one operator
is refused for another.

The agent is fixed by `DEWEE_AGENT_ID`. The browser can neither switch agents
nor bring its own gateway credentials.

**What leaves for the gateway and its LLM provider.** Each chat turn sends:

- the operator's message;
- the page-action manifest the Dashboard registered (names, descriptions,
  JSON Schemas, sensitivity);
- the page context, as a `[[dewee-page v1]]` block that the server prepends to
  the message.

Page context is meant to carry only non-secret summary state (route, filters,
selection, counts, statuses). The server still enforces the size limits and
strips secret-shaped values before forwarding:

- **Size limits:** 32 actions and 16 KiB per manifest, 4 KiB of page context.
  Violations get `400 invalid_actions`, `413 actions_too_large` or
  `413 context_too_large`.
- **Stripping:** fields with credential-like names (including bare `key` and
  `value`), plus bearer tokens, JWTs, provider and GitHub tokens, managed API
  keys, private keys, URL credentials, and long random-looking hex or base64
  strings.

Public resource ids (`ws_…`, `agent_…`, `art_…` and the other id prefixes the
sanitizer lists) are kept, in fields and inside routes, because page context
exists to carry them. Credential-bearing prefixes such as gateway leases are
not on that list. A field named `key` or `value` is always redacted, so
page-context fields need a more specific name, such as `filterValue`.

Stripping is a backstop, not the control. Pattern matching cannot recognise
every secret, so the Dashboard's page-context registry must never put a secret
value into page context in the first place.

Gateway history is per operator and per conversation, and is stored by the
Dewee gateway, not by Cloud Harness.

**Token custody.**

- `DEWEE_GATEWAY_TOKEN` and `DEWEE_WEBCHAT_SECRET` live only in the `api`
  service. Compose blanks them on the runner, and the compose boundary check
  asserts that no other service names a `DEWEE_` setting.
- The token is sent only in the gateway WebSocket `connect` frame. It never
  reaches the browser, the bundle, a response, or a log line.
- Gateway and run errors reach the browser as fixed messages, so a token or
  stack trace echoed by the gateway is not forwarded.
- The BFF logs only a route name and a short error code. Message bodies, page
  context, tool payloads and tokens are never logged.

**Prompt injection.** Anything the agent reads is untrusted and can carry
instructions: page context, tool results, and whatever it reads over MCP (file
contents, terminal output, diffs, logs).

- Page actions the agent proposes run in the browser through the typed action
  registry, and mutating or destructive actions need the operator's click.
- Path ids are authoritative (see above), so an action cannot aim a route at
  another resource.
- These controls do not cover the agent's own MCP calls.

**Dashboard page actions.** The React Dashboard advertises a typed action
registry to the widget
([`apps/dashboard/src/lib/page-actions.ts`](../apps/dashboard/src/lib/page-actions.ts),
[`apps/dashboard/src/features/assistant/`](../apps/dashboard/src/features/assistant/)).
Three rules hold for every action:

- **Confirm before any write.** Only `mutate` and `destructive` actions need
  confirmation; `navigate`, `read`, filter and open-wizard actions change only
  what the page shows and run directly. A `mutate` or `destructive` action only
  prepares a request. The Dashboard validates the agent's arguments strictly,
  builds the exact typed body itself, and shows it in a confirmation dialog: a
  plain-language card (effect, risk badge, the fields it sets) derived from
  that same request, with the exact method, path and body behind "Inspect raw
  payload". The card only reads the stored request; it is never a second
  source of what is sent. It sends that stored request only after the operator
  clicks confirm; dismissing the dialog is a denial reported to the agent.
  Agent arguments never reach the API as a raw payload, and no action is ever
  executed automatically. Creating secrets or API keys and deciding approvals
  have no action at all: those stay on their pages.
- **No secrets in page context or results.** Page context carries route,
  filters, selection ids, counts and statuses picked from an allowlist of
  fields. Action results carry ids and states. Secret values, one-time keys,
  file contents, terminal output, diffs and logs are never included. A failed
  send reports fixed text chosen by error class with the HTTP status and a
  short code, never the server's message, which can quote input or upstream
  text; the operator's toast shows that message. The BFF backstop applies the
  same redaction as page context to every `dewee-action-result` block in a
  chat message, so results of reads and writes are stripped too; the
  operator's own typed words are forwarded as written. The docked assistant
  pane's step list keeps only each action's name and outcome, in memory; the
  only thing persisted for it is the floating-or-docked display preference.
- **The widget holds no stored credential.** Every widget request sends the
  in-memory CSRF header and the session cookie. The widget's own visitor token
  is removed from `localStorage` as soon as the widget writes it, so it lives
  only in memory, and its styles are adopted as constructed stylesheets so the
  CSP needs no `unsafe-inline`.

`apps/dashboard/e2e/dewee-assistant.spec.ts` drives the real widget and BFF
against a scripted gateway and asserts all three.

**Owner opt-in: the agent's MCP key.** The Dewee agent reaches Cloud Harness
MCP through a managed API key with full static-client authority (see
[ADR 0005](adr/0005-dashboard-react-rewrite.md)). Managed keys carry no scope,
so the agent can read, write and execute in every workspace the owner can. Its
MCP calls do not pass through the Dashboard confirmation step, and the
confirmation rule above does not limit them. Revoking or rotating that key on
the API Keys page is the only control for the agent's MCP authority. Disabling
the webchat does not revoke it.

**Kill switch.** Unset `DEWEE_GATEWAY_URL`, `DEWEE_GATEWAY_TOKEN` and
`DEWEE_WEBCHAT_SECRET`, then recreate the `api` container. Every webchat route
then answers `503 dewee_disabled`, and nothing reaches the gateway. Rotating
`DEWEE_WEBCHAT_SECRET` invalidates every outstanding visitor token. It also
changes every visitor id, because each id is an HMAC under that secret. So
every operator loses access to their earlier webchat conversations: the
gateway keeps them under the old ids, but nothing can open them.

The assertions live in
[`apps/api/test/dashboard-dewee-router.test.ts`](../apps/api/test/dashboard-dewee-router.test.ts).

### Managed toolbox packages

Managed packages let an agent keep a CLI tool across workspaces and redeploys
without changing the executor image. They are off unless the operator sets
`PACKAGES_ENABLED`, and they stay inside the trust domain the owner already
accepts: a package runs with exactly the authority of any other command in a
workspace executor, never more. The decision and rejected alternatives are in
[ADR 0003](adr/0003-terminal-bash-and-managed-toolbox.md).

- **Plan, then digest-bound approval.** `packages_plan` resolves an exact
  version, lock, dependency count, size, and binaries without writing a release.
  `packages_apply` accepts only that plan's digest. With
  `PACKAGES_APPROVAL_MODE=required` the plan must first be approved on the
  Dashboard; any change to the plan changes the digest and invalidates the
  approval. Owner-bearer deployments have no Dashboard approver, so the runner
  refuses applies in that mode until the operator chooses `none` explicitly.
- **Isolated builder.** Resolution and builds run in a short-lived container
  from the pinned executor image with the same hardening as an executor
  (non-root, dropped capabilities, read-only root, resource bounds). Its only
  network is the provisioning network. The provisioning proxy is shared with
  toolkit acquisition helpers and has one allow-list: its `ALLOWED_HOSTS`
  (the Git and toolkit hosts set in Compose) plus the registry hosts the
  operator lists in `PACKAGES_PROXY_HOSTS`, each including its subdomains. A
  builder can therefore reach those Git and toolkit hosts too, and toolkit
  helpers can reach the opted-in registries. Before resolving, the runner
  probes the ecosystem's registry hosts through the proxy, and a refused host
  fails the plan as `UNAVAILABLE` naming that host. The builder receives no
  control-plane credential, workspace secret, or GitHub token, and user values
  reach it only as positional arguments. Resolution happens before approval,
  so it must not run package code: uv runs with `--no-build` (wheels only, no
  source-distribution build backend), and npm lifecycle scripts stay off
  unless `PACKAGES_NPM_LIFECYCLE_SCRIPTS` allows them.
- **Verified, immutable releases.** After the build the runner removes the
  builder, walks the staged tree (rejecting links that leave it, special files,
  and trees over `PACKAGES_MAX_RELEASE_BYTES`), records its digest and SBOM,
  and launch-checks every binary in a container with no network. Only then is
  the release published and bound. Executors and toolbox containers mount
  releases read-only under `/opt/chm-packages/<releaseId>`, so a workspace
  cannot alter a release another workspace uses.
- **PATH order.** Managed `bin` directories come after the workspace user's
  own `~/.local/bin` and before the image's system directories, so a managed
  package can add a command but a binary-name conflict between bindings is
  refused at plan and again at publish.
- **Crash recovery and cleanup.** Applies are durable rows; plan
  resolutions in progress are runner memory and are lost on restart. On
  startup the runner fails applies a crash interrupted, removes their staging
  trees, and marks releases whose tree is missing; an absent packages root
  marks and removes nothing, and a reconcile failure is logged without
  blocking startup. A missing release whose directory returns is restored only
  if its tree digest still matches, and its directory is removed otherwise.
  Uninstalling a binding and hourly garbage collection remove only releases no
  binding, profile, or retained history references, under the packages root.
  Profiles record which releases each running workspace mounts.
- **Residual risk.** A malicious or compromised package runs with workspace
  authority in every workspace bound to it. Approval, pinning, the network
  boundary, and rollback narrow that risk; they do not make untrusted packages
  safe.

Owners:
[`apps/runner/src/package-service.ts`](../apps/runner/src/package-service.ts),
[`apps/runner/src/package-store.ts`](../apps/runner/src/package-store.ts),
[`apps/runner/src/package-builder.ts`](../apps/runner/src/package-builder.ts),
and [`deploy/provisioning-proxy.mjs`](../deploy/provisioning-proxy.mjs).
Configuration is described in
[configuration](configuration.md#managed-toolbox).

## Decision plane

The Decision Plane ([ADR 0004](adr/0004-decision-plane.md)) is a second path,
after the skill suggester, by which harness state can reach the TypeSafe
endpoint. It is closed unless `DECISION_PLANE_PURPOSES` names a purpose *and*
the owner has stored a TypeSafe integration key.

- **Advisory only.** It can reorder MCP gateway search results that permission
  filtering already allowed, and it can attach `data.diagnosis` to a generic
  GitHub failure. It cannot add a tool, change an error code or `retryable`,
  retry anything, or grant access. The API rejects an ordering that is not an
  exact permutation of the candidates it sent. For `execution-risk` it can
  only keep or escalate an agent action the policy already marked
  discretionary; see [Agent execution policies](#agent-execution-policies).
  For `context-selection` it can only reorder the candidates a caller
  offered: the runner builds the order from typed per-candidate answers,
  discards any order that is not an exact permutation of the offered ids, and
  otherwise keeps the caller's deterministic order and bound.
  With the separate `failure-diagnosis` purpose, the same `data.diagnosis` can sit beside a generic `exec_run` or `bash`
  exit (`EXEC_NONZERO_EXIT`) and an `UNCLASSIFIED` agent terminal reason in
  `agent_result`; the exit code, reason code and verdict do not change.
  `supervision` only shows an `advisory: true` suggestion in
  `agent_status.supervision.advice`: the runner never steers or cancels a run
  on it, and the deterministic stuck-loop guard is unaffected.
  `test-selection` can only reorder the tests a caller named and mark a subset;
  every fallback keeps the caller's order, and it never replaces running the
  tests.
- **What leaves the runner.** For `mcp-routing`: the search query plus the
  names and shortened descriptions of the allowed candidate tools. For
  `failure-classification`: the action name, exit code, network profile, and a
  tail of the stderr and stdout. For `execution-risk`: a typed summary of the
  action (its class, counts of touched, test, manifest, CI and hidden paths, a
  command category with its argument count and a short digest (the first 16 hex
  characters of an unsalted SHA-256 of the argv, so it is deterministic and a
  guessed low-entropy command can be confirmed against it), whether the
  command runs `git push`, whether a branch or network host is named, the
  package ecosystem from a fixed list (anything else is `other`), diff size
  and test result). Paths, arguments, branch, repository and package names and the
  action's free-text reason are not sent. For `context-selection`: the
  caller's task text (at most 2,000 bytes) and a short text per candidate (at
  most 300 bytes, up to 24 candidates, each sent once); candidate ids stay in
  the runner and candidates are addressed by position, so the largest request
  stays under the provider's 16,384-byte body limit. Its caller, the project
  knowledge block, sends the agent's task, the repository URL's last path
  segment (never its host, owner, query or fragment) and each knowledge
  item's scope, kind, title and the start of its content, and only when the
  newest-first block does not fit whole. For `supervision`: counters of the
  run (tool calls, failures, the failure streak, successful mutations,
  distinct recent calls, elapsed seconds, the stuck-loop guard's state) and,
  for each of the last twelve calls, a fixed operation name and a runner error
  code; no output, argument, path, prompt or model text. For `test-selection`:
  the changed paths (at most 1,200 bytes), diff hunks (each cut to 800 bytes,
  at most 2,600 bytes in all) and candidate test names (up to 40, each cut to
  120 bytes and sent once) the caller supplied; sizes are UTF-8 bytes after
  JSON escaping, so the largest request stays under the provider's
  16,384-byte body limit. For `failure-diagnosis`: the operation label, the
  deterministic code and exit status, a count of recent failures of the same
  command, the network profile, and the redacted last 1,500 characters of a
  failed command's merged output; or, for an agent run, a fixed runtime label,
  the terminal status and the redacted last 1,500 characters of the stored
  terminal reason. The runner redacts a terminal reason whole before storing
  it, cut to 2,000 UTF-8 bytes, and stores a fixed placeholder if redaction
  fails. `failure-classification` alone sends neither.
  Repository contents are never sent beyond the diff hunks a `test-selection`
  caller chose to pass. The `autonomous` deployment profile enables none of
  `context-selection`, `supervision`, `test-selection` or `failure-diagnosis`.
- **Redaction fails closed, and comes before any cut.** Output and
  descriptions are redacted whole and only then shortened, so a secret that
  straddles the cut is replaced, never left as an unrecognised fragment. Every
  purpose removes the TypeSafe key, model-provider credentials, and known
  credential patterns (bearer tokens, prefixed API keys, JWTs).
  `failure-classification` and `failure-diagnosis` also remove the workspace
  secret snapshot and the
  transient GitHub action token, and a `context-selection` caller passes the
  secrets of the workspace it ranks for. The provider redacts every caller
  text a second time before egress, question wording included. If any of those cannot be read, nothing is
  sent. The key and endpoint allowlist stay in
  [`apps/runner/src/decision-plane/jev-provider.ts`](../apps/runner/src/decision-plane/jev-provider.ts),
  inside the runner.
- **Bounded and auditable.** Timeout, body size, and per-owner rate limits are
  owned by
  [`apps/runner/src/decision-plane/decision-plane.ts`](../apps/runner/src/decision-plane/decision-plane.ts).
  Each evaluation leaves one scalar-only `decision.evaluated` audit row; a
  burst refused by the rate limit is audited once per owner per minute and
  counted in full in the metrics. Prompt text and answers are not stored; a
  `test-selection` row records only how many tests were marked, never a test
  name. The
  metrics at `GET /api/v1/decision-plane/status` are in-memory, instance-wide
  aggregates, not per owner, and reset when the runner restarts.

## Capability presets and interactive agents

A capability preset (`research`, `safe-coding`, `ship-pr`, `full-autonomy`,
ordered from narrowest to widest) is bound by the owner to the Global or a
Project execution policy. It never grants anything by itself:

- **Only the owner binds a preset, and binding one is a weakening.** It is a
  field of the owner-authored policy document, saved through the usual
  Dashboard routes. Binding a preset where none was, raising it or removing it
  counts as a weakening that needs the owner's `weakeningDigest` confirmation
  and creates a normal policy revision; lowering one does not. A project preset
  may only narrow the global one; a wider one is refused at save and ignored in
  evaluation.
- **A caller may only narrow.** `agent_spawn.preset` must be at or below the
  bound preset. The admission
  ([`action-broker.ts`](../apps/runner/src/agent-governance/action-broker.ts),
  `admitInteractive`) runs inside the spawn's reservation transaction and fails
  closed: coding and policies on, one GitHub checkout, the workspace
  environment's project active, a bound preset, and a gate `ALLOW` for reading
  the repository under the budget's concurrency limit. The project comes from
  the workspace environment in the metadata store and the repository from the
  checkout URL; prompts, repository files, tool inputs and webhook payloads
  cannot select the preset, project or revision.
- **A ceiling in the gate.** The gate
  ([`gate-evaluator.ts`](../apps/runner/src/agent-governance/gate-evaluator.ts),
  step 2b) intersects the policy's bound preset with the preset a run was
  admitted under and denies, before any rule is read, an action class the
  preset does not admit (`PRESET_CLASS_EXCLUDED`), a `research` command whose
  programs are not all data-only, or that tells a data-only program to write a
  file (`sort -o`, `uniq IN OUT`; `PRESET_COMMAND_EXCLUDED`), a change to a
  dependency manifest of any ecosystem, which counts as `package_install`
  (`PRESET_CLASS_EXCLUDED`), and any change to a CI definition or a secret file
  such as `.env`, a private key, `kubeconfig`, Terraform state or a credential
  directory (`PRESET_PROTECTED_PATH`). The protected-path deny applies under
  every preset, `full-autonomy` included, even where the policy's path scope
  admits the file. This is deliberately stricter than the rules: a preset run
  must not rewrite the checks that judge its own work or touch credentials, and
  the deny also covers a file that `exec_run` wrote, because the commit and push
  path checks see it. The classes each preset
  admits are `CAPABILITY_PRESET_CLASSES` in
  [`agent-policy-api.ts`](../packages/contracts/src/agent-policy-api.ts). The
  preset bounds every action under the policy, automations included; the
  policy's own denies, scope, approvals and budgets still apply below it.
- **Activation is an ordinary edit.** Activating a preset in the Dashboard
  fills the draft from `presetGlobalPolicy` or `presetProjectPolicy`: an
  explicit `allow` default for each admitted class on Global, or a project
  restricted to the admitted classes. Scope, budget and approvals stay the
  owner's, and the save shows the runner's weakening diff like any other.
- **The same broker as coding automations.** An admitted agent is bound to its
  pinned revisions and workspace generation in `interactive_coding_runs`. Its
  edits, `exec_run`, Git reads, `github_read` and the mission operations go
  through the coding broker exactly as a coding workflow's do (receipt, trace span, revocation, budget,
  kill switch); `REQUIRE_APPROVAL` fails closed. Other agents of the same
  workspace keep the behaviour they had without presets and cannot reach the
  brokered tools. A spawn without a preset is unchanged.
- **`ship-pr` publishes through the runner, never the agent.** With
  `agent_spawn.ship` (`verifyCommand`, `baseBranch`, the caller's explicit
  argument, refused below `ship-pr`) the run
  ([`interactive-coding.ts`](../apps/runner/src/interactive-coding.ts)) first
  records the checkout's HEAD as its base, which must be exactly the remote
  base branch's commit (`BASE_UNVERIFIED` otherwise, so the pull request can
  hold no commit nobody gated). Once the agent succeeded, the coding engine's
  runner-owned steps run unchanged: verify, gated commit, create-only push of
  that commit to a new `agent/preset-<run>` branch through the push verifier,
  and the pull request, each with its receipt. Repository credentials stay in
  the runner's push helper; a verify command the gate would refuse is refused
  at admission. There is no owner wait for an interactive run, so a step held
  for approval fails closed (`ACTION_DENIED:APPROVALS_DISABLED`). A run that
  does not ship ends with its agent.
- **A remediation run updates only its ship run's own branch, by
  compare-and-swap.** `agent_spawn.remediate: {runId}` (`ship-pr` or
  `full-autonomy`, behind `AGENT_REMEDIATION_ENABLED`) lets a run fix failed
  checks or requested changes on a ship run's pull request. Lineage is proven
  only from the runner's own record: when a ship run's pull request opens, the
  runner leases the `agent/` branch it created, with the commit it pushed
  there, in `interactive_branch_leases`, bound to that run id, workspace,
  repository and project. The branch, the commit to move from, the verify
  command and the pull request all come from that lease, never from the
  caller, the agent, a fresh remote read, a CI log or a review comment, which
  stay untrusted input to the agent. The admission refuses, before any agent
  exists, a run id without a lease in this workspace (`LEASE_NOT_OWNED`), a
  merged pull request (`LEASE_STALE`), a lease another run still holds
  (`REMEDIATION_BUSY`), and an exhausted attempt bound (`REMEDIATION_LIMIT`).
  Attempts are counted durably when a run is admitted, in the spawn
  transaction, so a restart or a replayed spawn cannot hand one out twice. It
  also refuses a policy or preset whose pure gate would not allow the update
  push now (`ACTION_DENIED`). The update push is its own gate class,
  `update_branch`, admitted by the `ship-pr` and `full-autonomy` presets
  only. A policy saved before the class existed does not allow it, so updates
  fail closed until the owner re-applies the preset, which is a confirmed
  weakening. The gate also denies, as a platform invariant whatever the
  policy's branch scope says, an update of a branch outside `agent/` or one
  carrying a command or paths. The run must start on the leased commit, in
  the checkout, on the remote and as the head of its still-open pull request
  (`LEASE_STALE`). A pull request merged or closed on GitHub outside the
  runner, or one the merge step put in a merge queue (where an update push
  would drop it), closes the lease for good. It re-runs the verify
  command, commits on top of the leased commit, and pushes through the push
  verifier, which requires that commit as the only parent, so the update is a
  fast-forward. The push itself is `--force-with-lease` with that exact
  expected commit, a compare-and-swap that never overwrites a branch someone
  else moved (`LEASE_STALE`, nothing pushed). The update push is re-gated
  against the run's pinned revisions, so a policy or preset narrowed mid-run
  refuses it (`POLICY_STALE` or `PRESET_CLASS_EXCLUDED`). A replay after a
  lost answer is recognised by the push's idempotency key or by the branch
  already holding the run's commit, and never pushes twice. Turning
  `AGENT_REMEDIATION_ENABLED` (or `AGENT_CODING_ENABLED`) off fails running
  remediation runs before they push. The update push itself neither reads nor
  waits on the pull request's checks or reviews: the compare-and-swap is the
  authority on what it may move, and the next ship-pr or full-autonomy step
  (a human review, or the merge readiness checks) judges the result. Like the
  create push, verify binds to the working tree the agent left, not to a tree
  hash.
- **`full-autonomy` merges only under a fail-closed check.** The `merge`
  action class is admitted by `full-autonomy` alone, and the gate denies it
  without the Project's explicit `autoMerge` opt-in
  (`AUTO_MERGE_NOT_ENABLED`; the global policy cannot opt in, and adding the
  opt-in is a confirmed weakening). After the pull request opened, the merge
  step ([`interactive-merge.ts`](../apps/runner/src/interactive-merge.ts))
  reads the pull request, its reviews, the base branch's protection (through a
  runner-internal helper action, not an MCP tool) and the head commit's checks
  from GitHub. It merges, pinned to the verified commit, only when all of
  these hold:
  - The base is protected and requires checks.
  - Every required check is green on that exact commit. A check the protection
    binds to a GitHub App counts only that App's check runs; anything else
    under its name is `MERGE_CHECK_SOURCE_MISMATCH`.
  - No review requests changes.
  - Unless the Project turned `requireApprovingReview` off, someone other than
    the identity that opened the pull request (not a bot) approved that commit.
    Otherwise the run ends with `MERGE_REVIEW_REQUIRED` after the wait bound.

  The review default exists because the required checks run code the agent
  wrote: without a human review, an agent can change a test or build script so
  that its own checks pass. Turning the review off is a confirmed weakening.
  The review is only independent of the agent while the executor holds no
  GitHub credential. An owner-created `GH_TOKEN`/`GITHUB_TOKEN` runtime secret
  lets the agent approve its own pull request as the owner (when a GitHub App
  opened it), so it voids the review guarantee; that token could already push
  and merge directly. Do not combine it with an auto-merge Project.
  The harness's GitHub App must not be a bypass actor of the branch protection,
  or GitHub skips its own enforcement for the merge. Anything unreadable or
  unrecognised is `MERGE_STATE_UNKNOWN` and never merges, and a refusal leaves
  the pull request open. A merge-queue entry completes with `MERGE_QUEUED` and
  no merge commit. The threat model is in
  [ADR 0011](adr/0011-full-autonomy-auto-merge.md).

## Agent execution policies

Coding-agent execution policies are owner-authored
([ADR 0006](adr/0006-policy-governed-coding-agents.md)) and sit behind
`AGENT_POLICIES_ENABLED`. The policy store, the gate evaluator and the
Dashboard simulation sit behind that flag. Enforcement is the coding broker
(`AGENT_CODING_ENABLED`, see [Coding automations](#coding-automations)), which
calls the same evaluator through the `GateEvaluator` port for every action of
a coding run or of an interactive agent spawned with a capability preset
([Capability presets](#capability-presets-and-interactive-agents)). Other
agents are not governed by a policy, so there a saved policy changes
simulation results only.

- **One authority.** Only the owner writes policy, through owner-authenticated
  Dashboard routes with the usual Origin and CSRF checks. The principal comes
  from the session and the project from the route path, after the body is
  read. Webhook payloads, repository files, agent output and request bodies
  cannot select the principal, the project or the policy.
- **Projects only narrow.** A project policy may remove classes, add denies or
  mandatory approvals, shorten scope lists and lower budgets. A save that
  widens the global policy is refused, and evaluation ignores any widening
  field. A project can choose a class's effect only where the owner marked the
  class delegable. A policy for a project that no longer exists denies every
  action bound to it, and its effective-policy preview is empty.
- **One pure gate.** The simulation and the coding broker use one frozen
  evaluator instance and the same resolved snapshot and advisor availability,
  so a simulation returns what execution will start from. The one difference
  is the advisor: a discretionary action shows as pending (`ADVISOR_REQUIRED`,
  which is REQUIRE_APPROVAL) because the advisor's answer exists only at
  execution time. A simulation never calls the advisor. The descriptor's
  free-text reason is never read.
- **The advisor can only keep or escalate.** The Jev execution-risk advisor
  runs only when three opt-ins hold: the owner stored a TypeSafe key, the
  operator listed `execution-risk` in `DECISION_PLANE_PURPOSES`, and the
  global policy's `advisor.enabled` is true. A project may turn it off or make
  it stricter, never enable or loosen it, and enabling or loosening it is a
  weakening the owner confirms. It is asked only about an
  `advisor_or_approval` action that passed every deterministic check, and a
  confident low-risk answer is the only thing that lets that action run
  without a human. Every other outcome (advisor off or unconfigured, timeout,
  rate limit, invalid answer, low confidence, redaction failure) applies the
  policy's fallback: approval by default, or deny. An action whose paths touch
  a root CI/workflow file or a dependency manifest or lockfile is never sent
  to Jev: the advisor escalates it locally (`sensitive_paths`) and the policy's
  fallback applies, because a CI change runs with repository secrets and a
  dependency change is a supply-chain change, so a model's answer never clears
  it. The
  decision records the Jev decision id, risk and confidence, or the fallback
  reason. No answer
  lowers a deny or a required approval, including
  `PLATFORM_COMMAND_UNANALYZABLE`. The gate itself enforces the confidence
  floor, so no advisor implementation can clear an action with a `no_change`
  below it. Jev is told the class the gate judged (`publish_branch` for a
  declared class whose command runs `git push`), never only the declared one.
  The coding broker makes the execution-time call (`AgentPolicyService.decide`)
  for a coding run's actions (a lockfile install runs only on a plain `ALLOW`
  and never consults the advisor), so with the three opt-ins each qualifying
  action sends TypeSafe the redacted, runner-computed `execution-risk` summary
  listed under [what leaves the runner](#decision-plane); when redaction cannot
  complete nothing is sent and the fallback applies.
- **Platform invariants have two outcomes.** Credential and Docker access,
  network escalation, paths outside the workspace and privilege escalation
  deny before any policy is read. A command is an argv run through execve,
  with no shell, and the gate reads only argv: it unwraps the launchers whose
  options it knows exactly (such as `env`, `nice`, `timeout`, `xargs`,
  `setsid`, `npx`, `npm exec` and `busybox`) and reads each wrapped program.

  Shell strings are never analysed; they always require approval. A shell
  given `-c`, `env -S`, `npx -c`, `bun exec`, `eval`, `source` and an
  interpreter's inline code are all unanalyzable, whatever the string
  contains. Run commands as argv to keep them readable.

  The gate is a policy layer, not a sandbox. A program it does not know is a
  leaf command: when the owner's command scope admits it, the gate does not
  model whether its arguments make it run something else (a test runner's
  plugin option, a build tool's hook). Containment for that comes from the
  executor restrictions owned by `apps/runner/src/workspace-service.ts`, and
  in the coding flow the runner, not the executor, pushes branches and opens
  pull requests. The analysis itself lives in
  `apps/runner/src/agent-governance/command-analysis.ts`.

  A container runtime or privilege tool in program position, or the Docker
  socket handed to a program, is a definite match and denies. Inside a shell
  string, such a program at the start of a command also denies, and a
  `git push` there is treated as a push of unknown refs, so the publish policy
  and branch scope deny it. A command the analysis cannot read exactly is not
  denied: it needs owner approval with `PLATFORM_COMMAND_UNANALYZABLE`. That
  approval is mandatory, so no advisor answer, project rule or delegation
  lowers it, while a hard deny, a scope deny or the `publish_branch`
  evaluation of a detected push still wins. Besides shell strings, the
  following are unanalyzable:
  - setting an environment variable (a leading `NAME=value` or
    `env NAME=value`) outside a short safe list (`CI`, `NODE_ENV`,
    `FORCE_COLOR`, `NO_COLOR`, `TZ`, `LANG`, `LC_ALL`, `DEBUG`, and the npm
    settings `loglevel`, `color`, `progress`, `fund`, `audit`,
    `update_notifier` and `yes`), since variables such as `PAGER`, `EDITOR`,
    `LESSOPEN`, `GIT_*` or `npm_config_call` make a program run another one;
  - an unknown launcher option;
  - a program name containing shell syntax;
  - a shell or interpreter reading standard input;
  - a `git -c` setting outside a small safe list, or a git alias;
  - an unknown program given a shell, launcher, git, interpreter, container
    or privilege name as an argument (an option's value only counts when it
    names a shell, launcher, git, container runtime or privilege tool);
  - nesting beyond the analysis bounds.

  `command -v` and `command -V` only look a name up and are not a match.
  Data-only programs (`grep`, `rg`, `cat`, `echo`, `jq` and similar) are never
  treated as running their arguments, unless an option tells them to run a
  program (`rg --pre` or `-z`, `sort --compress-program`, `diff --paginate`).
  A tool whose program execution argv cannot show, such as `less` with its
  lesskey file, is not data-only.
  The analysis does not read the content of files a command runs (a script, a
  Makefile, a package script, git hooks). The executor's isolation stays the
  boundary for those, and the gate is defence in depth.
- **Branches are checked, not trusted.** Branch names must pass the basic
  `git check-ref-format` rules. A command that runs `git push` is also judged
  as `publish_branch`, and the stricter decision wins, so declaring it as
  another class cannot avoid a publish hard deny, approval or rule. A push
  must declare a branch and name an explicit refspec. Every pushed refspec
  must target that branch inside the branch prefixes, and `--all`,
  `--mirror`, `--tags` and deletions are refused.
- **Advisors only escalate.** An advisor may answer `no_change` or `escalate`.
  A discretionary action stays at REQUIRE_APPROVAL until a valid `no_change`
  arrives; a missing or malformed answer escalates. No advisor, project or
  prompt can override a hard deny or a mandatory approval.
- **Weakening is explicit and recorded.** A save, rollback or removal that
  loosens the effective policy requires a confirmation bound to a digest of
  the weakening list the owner reviewed, the operation (save, rollback or
  removal), the global revision, the target head version and the highest
  version the policy ever had. A confirmation given before another save or
  removal, or for another operation, is refused. The digest covers only a list
  shown in full: a change with more weakenings than one review can show is
  refused and must be made in smaller steps. A stale client gets a version
  conflict before any policy check. Revisions are
  immutable, the head moves by compare-and-swap, and every change is audited.
  Simulations are read-only and not audited.

## Storage and state limits

Workspace paths are server-generated and checked beneath the configured jobs
root. Worker paths reject absolute/traversal paths and symlink escapes. SQLite
stores workspace/principal, project/environment, encrypted-secret reference,
hashed API-key metadata, GitHub installation, artifact metadata, and redacted
audit state. Artifact
payloads use a separate runner-confined bounded root. Raw secret values are
encrypted with a versioned runner-held keyring and are never returned to the
browser; the keyring and GitHub App private key never cross into API, ingress,
or executor surfaces. Their executable owners are
[`apps/runner/src/metadata-store.ts`](../apps/runner/src/metadata-store.ts),
[`apps/runner/src/artifact-store.ts`](../apps/runner/src/artifact-store.ts), and
[`apps/runner/src/secret-keyring.ts`](../apps/runner/src/secret-keyring.ts).

Repository files may remain private to executor UID 10001. The runner meters
an active workspace with a fixed command inside its executor and checks a
newly cloned workspace with a no-network, capability-free helper mounted
read-only on the generated workspace path. A transient measurement failure is
retryable and does not close the workspace; only a successful measurement over
the ceiling triggers cleanup. If the host UID cannot remove executor-owned
files, cleanup uses a separate fixed no-network, capability-free helper;
startup reaps interrupted ephemeral helpers.

The current storage ceiling is not a hard quota. Per-principal workspace
admission, a host free-space floor, operation-boundary checks, and periodic
reaping reduce risk, but a process can still fill the shared filesystem between
checks. The shipped `MAX_ACTIVE_WORKSPACES_PER_OWNER` default already permits three
counted workspaces per principal, and raising it multiplies the per-workspace
container bounds rather than replacing them: every counted workspace keeps its own
memory, CPU, pid, and byte limits, and only their number grows.
Monitor the host and use a dedicated quota-backed filesystem before accepting
untrusted workloads.

The GitHub Actions SSH identity is separate from the operator's normal key and
must be installed with OpenSSH `restrict` plus the root-owned deploy forced
command. The wrapper accepts only the fixed deploy action and one exact commit
SHA, so broader privileges on the interactive operator account are not exposed
through the automation key.

Close/TTL removes the executor and workspace directory. Shell/session/task
state is in-memory and disappears on runner restart. Startup restarts surviving
executors to stop processes whose handles were lost; this remains a durability
limitation, not a security guarantee.

### Agent traces

Agent traces are off unless the operator sets `AGENT_TRACES_ENABLED`. When on,
the runner stores, per coding-agent run, span identifiers, timings, token
counts, cost, outcomes, bounded error classes, a closed allowlist of span
attributes, and a one-way `sha256:` digest of each tool input's canonical JSON
with the values of credential-named keys removed. It never stores prompts,
model output, raw tool arguments, auth headers, tokens, or the agent
environment. The only optional content is a tool-input preview, default `0`
bytes and capped at 512, built from a redacted copy (credential-named keys lose
their values; token- and key-shaped strings are replaced). Redaction runs only
for the preview, uses bounded patterns over at most the first 4 KiB of each
string, and walks a bounded share of the input, so an oversized or adversarial
tool input cannot stall the runner; the digest matches no patterns at all. The
redaction and attribute allowlist are owned by
[`apps/runner/src/agent-trace-recorder.ts`](../apps/runner/src/agent-trace-recorder.ts)
and
[`packages/contracts/src/agent-traces-api.ts`](../packages/contracts/src/agent-traces-api.ts).

Every read is scoped to the caller's principal, and a foreign trace is
reported exactly like a missing one. The API and Dashboard parse runner
results through the strict trace schemas, so an unexpected field fails closed
instead of reaching a client. Traces have bounded retention, a per-trace span
cap, and a per-principal quota. Exports are pull-only documents returned to
the owner; the harness opens no egress to a trace collector.

### Notifications

Notifications are off unless the operator sets `NOTIFICATIONS_ENABLED`. A
notification stores identifiers, its kind, a title bounded to 160 characters
and passed through the trace redaction (token- and key-shaped strings are
replaced, control and format characters removed), a primary relative
`/dashboard` link, and optional related `links`; never prompts, agent output,
issue bodies, or credentials. The primary link and the `trace` link must be
relative `/dashboard` paths without dot segments. A finished automation may add
two external links, and nothing else can:

- `pullRequest`, only when the URL the runner recorded from GitHub's answer to
  its own pull request call is exactly
  `https://github.com/<rule repository>/pull/<number>`.
- `source`, the page of the issue or pull request that started the run, only
  for providers that pin that URL's host when the delivery is normalized:
  GitHub (checked against the repository), Linear (`https://linear.app/`) and
  Jira (built from the connection's site). A custom webhook's URL is chosen by
  its sender, so it is never linked, and a workflow whose recorded provider
  disagrees with its connection gets no source link.

Both are re-checked by the contract and again by the Dashboard: a canonical
`https` URL with no user info, query or fragment, at most 300 characters. A
webhook sender, an agent or an issue author therefore cannot steer a
notification to an arbitrary host or put a credential in a link. Inbox reads and
writes are scoped to the session principal, and marking another principal's
notification is reported as not found and changes nothing. Delivery adds no
egress: the MCP Events channel uses the existing webhook sender and its callback
rules, and the GitHub channel only reports the automation's own comment.
Turning the MCP Events channel off also abandons the pending webhook deliveries
of the affected notifications, so a disabled preference stops the external send.
Owners:
[`apps/runner/src/notifications/notification-emitter.ts`](../apps/runner/src/notifications/notification-emitter.ts)
and
[`packages/contracts/src/notifications-api.ts`](../packages/contracts/src/notifications-api.ts).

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
  ([`request-security.ts`](../apps/api/src/request-security.ts)), binds to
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

## Provenance and workspace context security model

Cloud Harness MCP provides vendor-neutral coding context across AI agents (Claude, Codex, Cursor, Aider) while maintaining strict boundaries against prompt injection and privilege escalation:

### Passive discovery and zero execution

- `workspace_context` passively inspects allowlisted instruction files (the candidate list is `INSTRUCTION_CANDIDATES` in [`worker/harness-worker.mjs`](../worker/harness-worker.mjs)), language manifests, and declared test commands.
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
[`packages/contracts/src/repository-guidance.ts`](../packages/contracts/src/repository-guidance.ts):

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
`agent_spawn({ projectId })`; contract in [`docs/mcp-api.md`](mcp-api.md#project-launch-defaults),
resolver in [`project-launch.ts`](../apps/runner/src/project-launch.ts)) keep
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
([`project-knowledge.ts`](../apps/runner/src/project-knowledge.ts)) is marked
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
[`apps/runner/src/agent-state-repository.ts`](../apps/runner/src/agent-state-repository.ts):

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
  [`apps/agent-runtime/src/session-replay.ts`](../apps/agent-runtime/src/session-replay.ts)
  is the only scrub). A session is replayed only into a continuation on the
  same model profile, and its content is never returned through MCP.
- The rows sit in the runner state database for the configured retention. The
  pre-deploy backup in
  [`deploy/scripts/deploy-release.sh`](../deploy/scripts/deploy-release.sh)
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

### Durable agent engine

`AGENT_DURABLE_RUNTIME_ENABLED` lets an agent run on the pi-durable engine
instead of the default coding runtime. The session store, its claim, and its
bounds are owned by
[`apps/runner/src/durable-session-store.ts`](../apps/runner/src/durable-session-store.ts)
and [`apps/runner/src/agent-runtime-adapter.ts`](../apps/runner/src/agent-runtime-adapter.ts):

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
  ([operations](operations.md#durable-engine-upgrade-pi-durable-130-to-17-and-rollback)).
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
[`apps/runner/src/managed-cli-runtime-adapter.ts`](../apps/runner/src/managed-cli-runtime-adapter.ts)
and the driver under
[`apps/agent-runtime/src/managed-cli/`](../apps/agent-runtime/src/managed-cli/).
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
  not forward ([`docker/verify-managed-cli-runtimes.mjs`](../docker/verify-managed-cli-runtimes.mjs)).
- After the probe, every engine (Pi included) passes the same conformance
  check against the action manifest its adapter declares: an engine that
  cannot broker a granted proxy operation, or that declares any native action
  the policy gate cannot decide, is refused with `RUNTIME_UNSUPPORTED` before
  anything is reserved
  ([`runtime-adapters.ts`](../apps/runner/src/agent-governance/runtime-adapters.ts)).
  The manifest is a declaration; the flags, the bridge and the build check
  above are what keep a CLI's own tools off.
- At tool time every engine's proxied calls pass one command broker
  ([`command-broker.ts`](../apps/runner/src/agent-governance/command-broker.ts)),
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
([`agent-state-repository.ts`](../apps/runner/src/agent-state-repository.ts)).
`agent_status` reports it to the agent's own principal as `runRecord`, adding
the account an API-key run was admitted on; the Dashboard BFF projects only
those five fields (`agentProjection` in
[`dashboard-response.ts`](../apps/api/src/dashboard-response.ts)).

#### Native subscription login: the second owner opt-in credential exception

ADR 0015 decision 6b and ADR 0016 section 1a add a second exception to "no
credential inside a harness container", next to the `GH_TOKEN`/`GITHUB_TOKEN`
runtime secret above. A provider CLI signed in with a subscription
authenticates itself, so its login cannot stay behind the Model Gateway. The
exception is narrow and off by default:

- **Owner opt-in, per runtime.** `AGENT_CODEX_NATIVE_LOGIN_ENABLED` and
  `AGENT_CLAUDE_CODE_NATIVE_LOGIN_ENABLED`
  ([configuration](configuration.md#managed-agents)) are off. Off, the runner
  creates no credential home and no egress network, and every
  `agent_spawn.accountConnectionId` is refused with `FEATURE_DISABLED` before
  any connection is looked up. Compose still mounts the empty home root into
  the runner. Turn one on only on a self-hosted instance,
  and only after ADR 0016's open questions are closed for that provider and
  CLI version. Their status is in the table below. Neither provider's
  questions are all closed, and the owner-authorized canary has not run, so
  neither flag should be on in production yet.
- **Own connection only.** The runner's `CredentialBroker`
  ([`credential-broker.ts`](../apps/runner/src/credential-broker.ts)) re-reads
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
  [`agent-launcher.ts`](../apps/runner/src/agent-launcher.ts), and into the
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
  ([`native-login-egress.ts`](../apps/runner/src/native-login-egress.ts),
  program
  [`provider-egress-proxy.ts`](../apps/agent-runtime/src/provider-egress-proxy.ts)).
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
  ([`native-signin.ts`](../apps/runner/src/native-signin.ts)) in a short-lived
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
  ([`runtime-account-health.ts`](../apps/runner/src/runtime-account-health.ts)).
  New spawns on the same login are refused with `QUOTA_EXHAUSTED` until the
  evidence goes stale. The harness never substitutes another login or
  account. The report comes from the agent container. A native login belongs
  to one principal and is never granted, so forged evidence only refuses the
  forging principal's own login. API-key and organization accounts ignore
  the report.

#### Runtime account ownership and member grants

ADR 0016 section 2 separates personal from organization connections. The
executable owners are
[`runtime-account-connection-store.ts`](../apps/runner/src/runtime-account-connection-store.ts)
and [`credential-broker.ts`](../apps/runner/src/credential-broker.ts), with
negative tests in
[`runtime-account-grants.test.ts`](../apps/runner/test/runtime-account-grants.test.ts).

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
  ([configuration](configuration.md#managed-agents)) is off by default. Off, no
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

#### Runtime account health signals

With account admission on, upstream health
([`runtime-account-health.ts`](../apps/runner/src/runtime-account-health.ts))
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
  ([`agent-gateway-control.ts`](../apps/runner/src/agent-gateway-control.ts)),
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

### Agent tool effect receipts

The runner records every proxied agent tool call in an owner- and
workspace-scoped effect ledger in its state database, so a repeated delivery
returns the original outcome instead of acting twice
([`docs/mcp-api.md`](mcp-api.md#agent-tool-receipts-and-replay) describes the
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

### Agent missions and runner-side verification

A mission ([ADR 0013](adr/0013-mission-fan-out-and-runner-verification.md),
[`docs/mcp-api.md`](mcp-api.md) under `agent_spawn.mission` and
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

### Scoped SQLite memories with optimistic concurrency

- Memories are stored in SQLite `StateStore` (schema v5), isolated by `principal_id`:
  - `owner`: Principal-wide, persistent across workspaces
  - `repository`: Scoped to `(principal_id, repository_key)`, persistent across workspaces for that repository
  - `workspace`: Scoped to `(principal_id, workspace_id)`, reaped when the workspace is closed
- Mutations enforce Optimistic Concurrency Control via `expectedGeneration` (CAS) and automatic TTL expiration.

### Declarative lifecycle hooks & sandboxed execution

- Hooks are defined in `.cloud-harness/hooks.json` supporting declarative JSON format with named lifecycle events (`on_workspace_open`, `post_checkout`, `pre_commit`, `post_commit`, `manual`).
- Automatic lifecycle execution requires explicit owner activation (`hooks_activate`) pinned to the exact manifest SHA-256 digest.
- Modifying the hook script or manifest invalidates activation and blocks execution before process spawn.
- All hooks execute in the workspace's own unprivileged executor container, so they inherit its `networkProfile` (`dependency-access` is the shipped default, `network-none` the isolation opt-out), with no broker credentials and no Docker socket.

### Agents on dependency-access workspaces

An agent never runs a tool with network access. On a `network-none` workspace
its tools run in the executor. On a `dependency-access` workspace the runner
first runs a two-phase bootstrap, and every agent tool call then runs in a
separate network-disabled sandbox on the same checkout. The design and threat
model are in [ADR 0012](adr/0012-two-phase-dependency-bootstrap.md).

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
[`apps/runner/src/agent-tool-sandbox.ts`](../apps/runner/src/agent-tool-sandbox.ts)
and `prepareAgentDependencies` and `executeAgentProxy` in
[`apps/runner/src/workspace-service.ts`](../apps/runner/src/workspace-service.ts);
evidence:
[`apps/runner/test/agent-dependency-bootstrap.test.ts`](../apps/runner/test/agent-dependency-bootstrap.test.ts),
[`apps/runner/test/agent-tool-sandbox.test.ts`](../apps/runner/test/agent-tool-sandbox.test.ts)
and
[`apps/runner/test/agent-manager-dependency-bootstrap.test.ts`](../apps/runner/test/agent-manager-dependency-bootstrap.test.ts).

### Third-Party Agent Toolkits & Provisioning Network Firewall

- **Network-isolated helpers:** Ephemeral helper containers run on a dedicated `cloud-harness-provisioning` network (`internal: true`) with no default gateway. Direct raw TCP sockets fail with `ENETUNREACH`.
- **Dual-homed egress proxy:** All outbound provisioning traffic is forced through `provisioning-proxy:3128`. The proxy enforces destination allowlists (`allowedGitHosts` + catalog endpoints), blocks private IP ranges (RFC1918), loopback, and cloud metadata (`169.254.169.254`), and connects directly to validated numeric IPs to prevent DNS rebinding.
- **Secret Purpose Classification:** Secrets are marked `purpose: "runtime" | "provisioning"`. Provisioning-only keys are delivered exclusively via stdin pipe to ephemeral helpers on tmpfs and are strictly excluded from runtime container environments (`docker inspect`).
- **Operator-provided `built-in` skills are trusted control-plane content:** a `BUILTIN_SKILLS_ROOT` directory is mounted read-only into every executor at `/opt/cloud-harness/skills`, the tier that outranks owner, workspace, and repository skills. The harness never writes to it, never copies it into the toolkit cache, and reports its provenance as `built-in` / `trusted-control-plane`; the runner rescans that same host directory when building the context manifest, so the mounted partition and the attributed one cannot diverge. `BUILTIN_SKILLS_ROOT` is the single reserved name for this tier: a caller can never supply it as workspace environment, and the worker falls back to the fixed `/opt/cloud-harness/skills` mount target when it is unset. Because the tier wins name resolution, an operator hosting content there — including licensed vendor material on their own host — overrides same-named skills from any other tier; that precedence is deliberate and is why the mount is operator-only and never caller-selectable. `skills_run` still requires the caller to pin the approved bundle digest, so a tampered script cannot be executed by replaying an older digest.
- **Licensed kit content is verified before it becomes owner-skills:** the `agentkit` toolkit kind is the only source that reads a paid, registry-published artifact. The runner resolves the signed manifest with the principal's stored licence token, verifies the manifest's Ed25519 signature against the pinned `AGENTKIT_REGISTRY_KEY_ID`/`AGENTKIT_REGISTRY_PUBLIC_KEY`, downloads the pre-signed artifact, and verifies its SHA-256 against that signed manifest before a single member is unpacked. No caller-supplied credential, key, or artifact URL is accepted, and a missing key or credential fails closed. Because the content is licensed rather than public, the kind is `owner`-scoped only: it is mounted read-only and never materialized into a repository that could later be published. Package inspection and extraction run in network-disabled helper containers (`--network none`, UID 10001, `--read-only`, `--cap-drop ALL`, `no-new-privileges`), archive members are validated as kit-relative before extraction, and the extracted tree must contain exactly one kit root with no pipes, sockets, or device nodes. The licence token must be a `provisioning`-purpose global secret, which the runtime envelope injection excludes; a `runtime`-purpose token is refused with `INVALID_INPUT`. The token is read from the secret store at resolve time and never enters the executor.

### Subagent Model Provider Credential Isolation & Gateway Control

- **Zero Credential Exposure:** Provider API keys (every provider in `packages/contracts/src/model-provider-registry.ts`) are write-only, encrypted in StateStore (schema v9) via `SecretKeyring` (AES-256-GCM) with domain-separated AAD (`purpose: "model_provider_credential"`). Keys are never injected into workspace environment variables, executor containers, or Pi subagent containers.
- **Runner-only Provider Requests:** Model catalog discovery (`apps/runner/src/model-catalog/`) is the runner's only outbound use of a decrypted provider key outside the gateway. Requests go through `apps/runner/src/model-provider-http.ts`: registry hosts only (or the operator's custom upstream host, or the public metadata host `models.dev`, which never receives a key), credential-free HTTPS on port 443, the resolved address checked against private and reserved ranges and pinned for the connection, no redirects, and bounded time and response size. Only an active credential is decrypted, for one listing, and the key is sent only in that provider's auth header in the credential's stored auth mode. For a provider whose registry entry names a session header (OpenCode Go's `x-opencode-session`), each listing also sends that header with a fresh random id, which identifies nothing; failures are reduced to fixed error categories, so neither the key nor provider response text reaches logs or the dashboard. Credential-backed catalog snapshots are keyed by principal, credential, and key version and are deleted with the credential. Only public, credential-free lists are shared across principals: OpenRouter's catalog and a registry provider's public models endpoint (`auth: 'none'`, OpenCode Go's), which is listed without any key and cached in memory only. OpenCode Go's per-model prices come from the public models.dev registry (`https://models.dev/api.json`), which OpenCode's own client reads; it is fetched without any credential through the same pinned, bounded client (`assertPublicMetadataUrl`) and cached in memory only.
- **Framed Stdin Control Transport:** Gateway configuration snapshots and credentials travel strictly over stdin via `docker exec -i` to the Gateway's internal Unix domain socket (`mode 0600`), ensuring secrets never appear in command-line arguments, environment variables, or disk logs.
- **RAM-Only Active Projections:** Model Gateway retains active credentials and profile revisions exclusively in memory. Each accepted snapshot replaces every credential and revision an earlier snapshot loaded, so a deleted credential or a revision the runner no longer exports is dropped from the gateway's registry on the next push instead of staying loaded until the gateway restarts. Profiles configured at gateway startup are kept: a snapshot revision that reuses one of their IDs is rejected. A snapshot is validated whole before it is applied, so a rejected one leaves the previous set active. A request already in flight completes with the key it started with, and a lease whose revision was evicted is refused as an invalid lease rather than falling back to another route ([`apps/model-gateway/src/control.ts`](../apps/model-gateway/src/control.ts)). The runner pushes one snapshot at a time, each built after the previous push landed ([`apps/runner/src/agent-gateway-control.ts`](../apps/runner/src/agent-gateway-control.ts)), and reconciles again after reserving the agent and before issuing its lease, so a snapshot built before the agent existed cannot leave its revision missing once the agent runs ([`apps/runner/src/agent-manager.ts`](../apps/runner/src/agent-manager.ts)).
- **Strict SSRF Guard on Custom Endpoints:** Custom upstream endpoints are strictly validated for public HTTPS origins on default port 443. Query strings, fragments, userinfo, encoded path separators, and directory-only paths are refused when a profile revision is created or edited (`resolveProviderUpstreamUrl` in `packages/contracts/src/model-provider-registry.ts`); private IPv4/IPv6, loopback, link-local, AWS metadata (`169.254.169.254`), and IPv6 forms that embed or translate IPv4 (IPv4-mapped and -compatible, SIIT, NAT64, 6to4, Teredo) are refused as address literals at gateway apply-time and as resolved addresses, which are pinned, at request socket connection (`isUnsafeAddress` in `apps/model-gateway/src/config.ts`), and redirects are not followed. Revisions stored before that create/edit check keep applying unchanged and meet it on their next edit.
- **Bounded Model Requests:** Each agent model request must stay within what the gateway can meter and what the workspace's network profile allows. The gateway never asks the provider to fetch or run anything for the agent, so it refuses: any tool type other than the caller-executed `function` and `custom` tools; the fields `plugins` and `web_search_options` on every path; stored Responses context (`previous_response_id`, `conversation`, an object-valued `prompt`); on the Anthropic Messages route, any typed tool (only client tools with a name and no type, or `custom`), and the `mcp_servers` and `container` fields; and any image, audio, video, file, or document part that names a provider file ID or a URL other than a `data:` URL. A provider-hosted web search, code interpreter, or remote MCP tool, or a remote media URL the provider downloads, would let an agent in a `network-none` workspace reach the network or remote MCP servers through the provider, and stored context or files would add tokens the per-request reservation cannot bound. Each refusal is a `400 invalid_model_request` that names the refused field, tool type, or media part type and field. Media carried inline as a `data:` URL or base64 stays allowed and is reserved with a per-part surcharge; an agent can still inline content it has read itself, within its own workspace's network profile. The rules are in [`apps/model-gateway/src/budget.ts`](../apps/model-gateway/src/budget.ts).
- **Connection Verification Boundary:** `model_connection_verify` runs in the runner, the only service that can decrypt a provider key, and only for an `ACTIVE` credential the requesting principal owns. Requests go through the pinned provider client in [`apps/runner/src/model-provider-http.ts`](../apps/runner/src/model-provider-http.ts): each registry provider only to its own hosts (a custom provider only to its upstream's own public host), NAT64/6to4 and other private or reserved addresses refused, the address checked and pinned per connection, no redirects, and one deadline that includes name resolution plus a response size bound. Checks are rate limited per principal and audited as `model_connection.verified` with the actor (`dashboard` or `mcp`), the outcome, target kind and ID, credential ID and key version, model, API mode, elapsed time, and token counts; the key is never recorded. A draft check from the Dashboard for a Custom credential sends the key to the submitted HTTPS upstream, the same trust the owner extends when saving a profile with that upstream; this is an accepted owner decision. Over MCP that decision is narrowed: a draft check may use only an upstream the principal's profiles on that credential already use (see Model Setup over MCP below). For a provider whose registry entry names a session header (OpenCode Go's `x-opencode-session`), every request of one check carries that header with one random id generated for that check. Result messages are provider text with the key and key-like fragments removed, a rejected key gets fixed wording, and request headers are never echoed. A draft result can be kept on the profile revision a later save creates, but the browser never supplies the result: the runner holds it in memory behind a random, principal-bound, single-use, short-lived reference and attaches it only when the save's credential, key version, model, API mode, and resolved upstream all match. The owner is [`apps/runner/src/model-verification/`](../apps/runner/src/model-verification/).
- **Provider Session Header:** A registry provider may name a session header that its docs ask clients to send (OpenCode Go asks for `x-opencode-session`). The runner exports the name with the credential in the gateway snapshot, and the gateway accepts it only if it is a lowercase header name outside the headers it sets itself and the hop-by-hop, framing, encoding, proxy, and cookie headers; otherwise the whole snapshot is rejected. The header value is always the calling agent's id, never snapshot data. That id is random and not a secret, but it is stable for one agent, so for OpenCode Go the gateway now sends it to `opencode.ai` by default; before, only an operator who set `MODEL_GATEWAY_SESSION_HEADER` sent any agent id upstream. The variable remains the fallback for every provider without its own header. The owners are `assertSessionHeaderName` in [`apps/model-gateway/src/config.ts`](../apps/model-gateway/src/config.ts) and the snapshot handling in [`apps/model-gateway/src/control.ts`](../apps/model-gateway/src/control.ts).
- **Provider Response Headers:** The gateway answers the agent with its own headers, not the provider's: a content type reduced to JSON, event stream or binary, fixed no-store and nosniff headers, its request id and, on a provider `429` or `503`, a `Retry-After` that is a plain number of seconds (sent without leading zeros) or an IMF-fixdate HTTP date naming a real instant, so the agent's runtime can wait as the provider asked. Any other provider header, and a `Retry-After` in any other form or on another status, is dropped. The owner is `forwardableRetryAfter` in [`apps/model-gateway/src/upstream.ts`](../apps/model-gateway/src/upstream.ts); the evidence is `apps/model-gateway/test/model-gateway.test.ts`.
- **Retry Marker and Spend:** Every gateway error response carries its own `x-should-retry` (a provider's is never forwarded): `true` only for a provider `429`, `502` or `503` and for a provider connection that failed before any response, `false` for every gateway refusal, including a lease budget refusal (a budget `429` stays a budget error), and for any other provider status. The agent runtimes retry only at the provider-request layer, which re-sends a request whose failure arrived before any response body, so a retry never repeats streamed output or a tool call; the turn-level retry that would re-run a partly streamed turn stays off. Each attempt is a separate gateway request that reserves and settles against the same lease (a failed attempt keeps its whole reservation), so retries are counted once each and never pass the hard spend limits, and the retry waits of each model request stay within half of the agent deadline (a bound per request, not for the whole run), which still ends the run. Owners: `isRetryableTransportFailure` in [`apps/model-gateway/src/gateway.ts`](../apps/model-gateway/src/gateway.ts), `RETRYABLE_UPSTREAM_STATUSES` in [`apps/model-gateway/src/upstream.ts`](../apps/model-gateway/src/upstream.ts) and [`apps/agent-runtime/src/session-policy.ts`](../apps/agent-runtime/src/session-policy.ts); evidence: `apps/model-gateway/test/model-gateway.test.ts`, `apps/agent-runtime/test/provider-retry.test.ts`.
- **Model Window and Compaction Spend:** The model window the runner puts in an agent's start record never promises more input than the gateway accepts for one request: the gateway estimates input as one token per request byte, so the window's input share is the smaller of the profile's per-request input bound and the agent's lease input budget divided by four bytes per token, and the output cap is bounded by the lease's and the profile's output limits. The cached model catalog (read without any provider request) can only narrow the window to the model's own limits; an unknown model or an unreadable catalog leaves the profile and budget bound in place. Auto-compaction in both agent runtimes summarises older turns at three quarters of that input room. The summarising call goes through the same model gateway and lease as every other model request, so it is reserved, charged and refused against the same hard spend limits, and its usage is reported with the run's usage; a budget refusal of a summary is the ordinary `LIMIT_EXCEEDED`. The durable runtime's background compaction stays off, so no compaction request runs beside the turn it belongs to. Owners: [`apps/runner/src/agent-model-window.ts`](../apps/runner/src/agent-model-window.ts) and `compactionPolicy` in [`apps/agent-runtime/src/session-policy.ts`](../apps/agent-runtime/src/session-policy.ts); evidence: `apps/runner/test/agent-model-window.test.ts`, `apps/agent-runtime/test/auto-compaction.test.ts`.
- **Thinking and Image Spend:** A model profile's thinking level and image input are opt-in and default off. Reasoning tokens are reported by the provider as output and charged by the model gateway against the lease's output and cost limits, so thinking can never spend past the hard budget; the runtime asks for reasoning only when the profile opts in. Image input reaches an agent only when the profile opts in and the cached catalog reports vision for the model; otherwise the runtime blocks images. No agent tool returns images yet, so the opt-in has no effect today. The gateway reserves `MEDIA_PART_RESERVE_TOKENS` of input for every media part before the request, so an image is charged against the same lease. Owners: `startRecord` in [`apps/runner/src/agent-manager.ts`](../apps/runner/src/agent-manager.ts), [`apps/agent-runtime/src/pi-session.ts`](../apps/agent-runtime/src/pi-session.ts), [`apps/model-gateway/src/budget.ts`](../apps/model-gateway/src/budget.ts); evidence: `apps/runner/test/agent-manager.test.ts`, `apps/agent-runtime/test/model-options.test.ts`.
- **Lease Heartbeat and the Wall TTL:** Live work (a running agent, task, operation or terminal, or a shell or session used within the idle TTL; an abandoned one stops counting) refreshes a workspace's idle lease on every reaper pass, through the same activity refresh a tool call makes. The refresh is capped at `hardExpiresAt` and never writes it, so the hard wall TTL still ends a busy workspace and keeps its executor bounded in time; nothing else is extended. Owner: `heartbeatLiveWork` in [`apps/runner/src/workspace-service.ts`](../apps/runner/src/workspace-service.ts); evidence: `apps/runner/test/workspace-lease-heartbeat.test.ts`.
- **Emergency Checkpoint Contents:** The pre-expiry, expiry and drain checkpoint is an allowlist, not a copy of the checkout: only tracked changes and untracked files that Git does not ignore, as a patch built by the worker inside the executor or an offline (`--network none`), read-only, unprivileged helper, so no repository-controlled Git runs in the runner. No repository-controlled program runs in the worker either: external diff drivers, text conversion, hooks and fsmonitor are off, every configured filter driver gets empty `clean`, `smudge` and `process` commands and `required=false`, attributes come from the empty tree with no attributes file, and the real index is never changed. Paths with a `.git` segment, credential-shaped names (including cloud, cluster and registry stores such as kubeconfig, `*.tfstate` and `.docker/config.json`), binary and non-UTF-8 files, files over the per-file cap and anything past the total cap or time budget are skipped and listed by name only. The total cap also keeps the worker response within the output cap the runner reads it under, so a large change set loses files, never the whole capture. The worker never reads the environment into the patch, symbolic links are recorded as links (never followed), and the workspace secret redactor scrubs the patch and the listed names before the artifact is stored under the principal's artifact quota. The wall TTL is not extended for it: the capture runs beside the reaper, and a deadline that passes first is handled by a single capture from the retained checkout after expiry. A graceful runner stop adds a bounded best-effort `drain` capture for workspaces with a running executor; it and any wall-TTL capture still running share one time budget and one abort signal, so the stop stays within the shutdown grace, and a drain patch identical to the latest stored checkpoint (compared by SHA-256) is not stored again. Owners: [`apps/runner/src/workspace-checkpoint.ts`](../apps/runner/src/workspace-checkpoint.ts), `workspaceCheckpoint` in [`worker/harness-worker.mjs`](../worker/harness-worker.mjs); evidence: `apps/runner/test/worker-checkpoint.test.ts`, `apps/runner/test/workspace-emergency-checkpoint.test.ts`, `apps/runner/test/workspace-checkpoint-output-cap.test.ts`.
- **Profile Change Guard and Audit:** A profile create or update can be checked without writing it: `model_profile_validate` (Dashboard route `POST /api/v1/agent-model-profiles/validate`) runs the same runner-side plan step as the save, so the dry run refuses exactly what the save refuses and reports the revision the save would write, without sending any provider request or consuming a draft verification reference. It also reports the changes that widen what an agent may spend, use, or reach: a move to another credential, raised limits, prices lowered below what the gateway would charge today (unless the runner matched the new price against a catalog), override prices carried to another model or credential, proxy operations outside the current set, and a custom upstream that no revision of an existing profile on that credential uses (superseded revisions still count, so a URL the owner once saved stays bound until its profile is deleted). An update whose current revision cannot be read fails closed and reports every escalation the new revision carries. Dashboard saves are the owner acting directly and are not blocked by these findings. Every profile create, update, activation, disable, and delete is audited in the same transaction as the change as `model_profile.<action>` with the actor, status, credential, provider, model, API mode, limits, and price source; the `model_profile.change_refused` event records an MCP save the guard refused. A save plans its revision under its transaction's write lock and commits exactly that plan, so a check run on the plan sees what is written. Prices, URL paths, and keys are never recorded, and a custom upstream is named by its host only. The classifier is [`apps/runner/src/model-profile-guard.ts`](../apps/runner/src/model-profile-guard.ts); the plan and write steps are in [`apps/runner/src/model-profile-state-repository.ts`](../apps/runner/src/model-profile-state-repository.ts).
- **Model Setup over MCP:** The public `model_*` tools let an MCP client, which may act on instructions from repository content or a model, prepare profiles without gaining the owner's spending or key-routing authority. They run in the runner on the Dashboard's control service, scoped to the calling principal, and no tool creates, reads, or rotates a key, activates, disables, or deletes a profile, refreshes the catalog, or changes a spend policy (`packages/contracts/test/internal-runner-api.test.ts` keeps those operations internal). A created profile is always saved `DISABLED`, so the gateway serves nothing an MCP client saved until the owner activates it. Every escalation the Profile Change Guard reports refuses an MCP create or update inside the save's transaction with `OWNER_APPROVAL_REQUIRED`, whatever the profile's status; the transaction rolls back, and the refusal is audited afterwards as `model_profile.change_refused` with the actor `mcp`. An update that moves a profile to another credential (`credential_changed`) is refused even with catalog prices, so nothing over MCP can redirect a profile's spend to another provider account. A create has no approved baseline to compare with, so only an unbound Custom upstream can refuse it: its limits, override prices, and proxy operations are whatever the client chose. Activating it on the Dashboard approves that whole MCP-authored revision, so the owner reviews its limits, prices, and proxy operations before **Activate**. A draft `model_connection_verify` naming a Custom upstream that no profile of the principal on that credential uses is refused before any request, audited as `model_connection.refused`, so an MCP client cannot send a stored key to a new host. Every result, including a replay, is parsed against its strict schema before it leaves the runner. The idempotency records (keyed by principal, tool, and key, with a SHA-256 input fingerprint, kept 24 hours) hold the saved profile's metadata, which carries no key. The owners are `executeModelTool` in [`apps/runner/src/dashboard-control-service.ts`](../apps/runner/src/dashboard-control-service.ts), [`apps/runner/src/model-tool-operations.ts`](../apps/runner/src/model-tool-operations.ts), and [`apps/runner/src/model-tool-idempotency.ts`](../apps/runner/src/model-tool-idempotency.ts); the evidence is `apps/runner/test/model-tool-operations.test.ts` and `test/integration/mcp-model-tools-http.test.ts`.
- **Read-only Owner Injection:** Toolkits selected under `owner` scope are projected to `/job/toolkit-projection/owner-skills/` and mounted read-only at `/opt/cloud-harness/owner-skills:ro`, keeping `git status --porcelain` 100% clean.
