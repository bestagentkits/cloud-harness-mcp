# Dashboard security

Part of the [security model](../security-model.md).

## Dashboard Terminal

The Dashboard Terminal gives the operator an interactive PTY without adding a
new place where commands run. The decision and its rejected alternatives are
recorded in
[ADR 0003](../adr/0003-terminal-bash-and-managed-toolbox.md); this section records
the boundary it keeps.

- **Same executor, no new authority.** The runner opens the PTY through the
  Docker Engine API exec call on the socket it already holds, inside the
  workspace's existing hardened executor, as uid 10001. Nothing runs in the
  API, the runner, or on the host, and the executor gains no capability, mount,
  or credential. Because the exec needs the Engine API directly, terminals
  require a unix `DOCKER_HOST`; any other value makes them unavailable rather
  than falling back to another transport. Owner:
  [`apps/runner/src/docker-pty.ts`](../../apps/runner/src/docker-pty.ts).
- **Dashboard-only, re-authorized per call.** Terminal operations are internal
  runner operations, not MCP tools; agents keep `shell_*` and `sessions_*`. The
  browser reaches them only through the dashboard BFF, under the same session
  principal, Origin, and CSRF checks as every other dashboard mutation, and
  request bodies cannot name a workspace, terminal, or principal. The runner
  re-checks that the workspace is owned and active on every call. Owners:
  [`packages/contracts/src/terminal-schemas.ts`](../../packages/contracts/src/terminal-schemas.ts),
  [`apps/api/src/dashboard-terminal-router.ts`](../../apps/api/src/dashboard-terminal-router.ts),
  and the `terminal_*` dispatch in `executeInternal` of
  [`apps/runner/src/workspace-service.ts`](../../apps/runner/src/workspace-service.ts).
- **Bounded in memory.** A per-workspace terminal limit, an idle timeout, a
  maximum lifetime, an input size cap with backpressure, and a retained output
  window addressed by absolute cursors bound what one browser can hold open.
  A reader that fell behind is told how many bytes it missed instead of
  receiving a silently incomplete screen. Long-poll reads are capped and end
  when the browser disconnects, so an abandoned tab does not park a runner
  wait. Limits are configured as described in
  [configuration](../configuration.md#dashboard-terminal) and enforced in
  [`apps/runner/src/operation-manager.ts`](../../apps/runner/src/operation-manager.ts).
- **Redaction and audit.** PTY output passes through the workspace's streaming
  secret redactor before it is retained, so an injected secret value is neither
  kept nor sent to the browser; the [redaction limits](tools-secrets-and-storage.md#secrets-management-and-ingest-time-stream-redaction)
  still apply. The audit log records only `terminal.opened` and
  `terminal.closed` with lifecycle metadata (status, end reason, exit code);
  keystrokes and output are never audited, and the PTY transport never logs
  payloads.
- **No resumption.** PTYs live in runner memory. A runner restart forgets
  them, the dashboard reports them as lost, and nothing is resumed. Close ends
  the whole PTY session, including job-control children.
- **Browser posture.** The emulator is the vendored `@xterm/xterm` and
  `@xterm/addon-fit`, served same-origin from an explicit allow-list in
  [`apps/api/src/dashboard-assets.ts`](../../apps/api/src/dashboard-assets.ts)
  from the pinned dependency, never from a CDN. The legacy dashboard CSP is
  unchanged.
  xterm writes styles from script, which `style-src 'self'` blocks, so
  [`apps/api/dashboard/dashboard-terminal.js`](../../apps/api/dashboard/dashboard-terminal.js)
  installs a CSSOM adapter that turns script-created `<style>` elements and
  `style` attributes into constructed stylesheets and `style.cssText`.
  Markup-delivered styles stay blocked and no nonce or `'unsafe-inline'` is
  introduced. The asset confinement is asserted by
  [`apps/api/test/dashboard-ui-contract.test.ts`](../../apps/api/test/dashboard-ui-contract.test.ts).

## Dashboard 2.0 React shell

The React Dashboard ([ADR 0005](../adr/0005-dashboard-react-rewrite.md)) is served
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
[`apps/api/src/dashboard-security.ts`](../../apps/api/src/dashboard-security.ts)
and applied in
[`apps/api/src/dashboard-react-assets.ts`](../../apps/api/src/dashboard-react-assets.ts),
which serves only files named by the startup-validated Vite manifest, renders
the HTTP-only theme cookie from a fixed set of values, and answers unknown
Dashboard navigations with a 404 shell. The `?ui=react|legacy` canary sets the
`ch-dashboard-ui` cookie (`Path=/dashboard; HttpOnly; Secure; SameSite=Lax`, so the
pin survives the cross-site Access sign-in redirect and links from other sites)
and redirects to the same Dashboard path, never off it. A cross-site GET can
set that cookie, but it only selects which first-party UI an operator sees after
Access; it grants no authority and carries no data, so the impact is low and
`?ui=legacy` reverses it. The assertions live in
[`apps/api/test/dashboard-react-shell.test.ts`](../../apps/api/test/dashboard-react-shell.test.ts).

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
  ([`apps/dashboard/src/lib/one-time-reveal.ts`](../../apps/dashboard/src/lib/one-time-reveal.ts)).
- **Wizard restore is allowlisted and session-scoped.** A multi-step wizard may
  keep its step and non-secret choices in `sessionStorage` (prefix
  `ch-dashboard-restore:`) so a reload does not lose progress. Each wizard
  rebuilds that entry from an allowlist on both write and read, so an injected
  key is neither restored nor written back, and the entry is removed on cancel
  and save ([`apps/dashboard/src/lib/restorable-state.ts`](../../apps/dashboard/src/lib/restorable-state.ts),
  `parseStoredWizard` in
  [`apps/dashboard/src/features/models/models-wizard-state.ts`](../../apps/dashboard/src/features/models/models-wizard-state.ts)).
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
  ([`open-workspace-model.ts`](../../apps/dashboard/src/features/workspaces/open-workspace-model.ts)).
  The cockpit deploy wizard keeps only the chosen target name; deployment,
  skill and hook output stays in component state.
- **Writes use the unchanged BFF boundary.** Every mutation sends the session
  cookie and the in-memory CSRF token; a `session_ended` 401 bootstraps a new
  session and retries once, anything else surfaces the sign-in path. The
  embedded assistant's writes take the same path
  ([`widget-host-setup.ts`](../../apps/dashboard/src/features/assistant/widget-host-setup.ts)),
  so it recovers after an API restart without a reload. Fences
  (`expectedGeneration`, plan digests) are sent exactly as the legacy shell
  sends them, and a 409 reloads the latest version instead of retrying.

[`apps/dashboard/e2e/bff-write-security.spec.ts`](../../apps/dashboard/e2e/bff-write-security.spec.ts)
proves the CSRF, Origin and expired-session paths against the real in-process
BFF, and
[`one-time-reveal.spec.ts`](../../apps/dashboard/e2e/one-time-reveal.spec.ts) and
[`write-paths.spec.ts`](../../apps/dashboard/e2e/write-paths.spec.ts) check that
no secret reaches the DOM, form values, Web Storage, IndexedDB, Cache Storage,
cookies, the console or any read response. That the TanStack Query cache never
holds a one-time reveal is asserted at unit level
([`one-time-reveal.test.tsx`](../../apps/dashboard/src/lib/one-time-reveal.test.tsx)),
because the in-memory cache is not reachable from the page.

## Dashboard path ids are authoritative

A Dashboard BFF mutation acts on the resource its URL names. When a JSON body
repeats a path id (`workspaceId`, `environmentId`, `name`, `skillId`, and so
on) with a different value, the request is refused with
`400 path_id_mismatch` before the runner is called. A body that repeats the
same value is accepted, and the path value is always the one forwarded. This
keeps page actions built by the Dewee agent, and any other client, from aiming
a route at a different resource than the one it called. The owner is
[`apps/api/src/dashboard-path-ids.ts`](../../apps/api/src/dashboard-path-ids.ts).
The per-route regression table is
[`apps/api/test/dashboard-path-id-authority.test.ts`](../../apps/api/test/dashboard-path-id-authority.test.ts).

## Dashboard webchat (Dewee)

The Dashboard webchat ([ADR 0005](../adr/0005-dashboard-react-rewrite.md)) talks
to a Dewee agent through a BFF under `/dashboard/api/v1/dewee/`
([`apps/api/src/dashboard-dewee-router.ts`](../../apps/api/src/dashboard-dewee-router.ts)).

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
([`apps/dashboard/src/lib/page-actions.ts`](../../apps/dashboard/src/lib/page-actions.ts),
[`apps/dashboard/src/features/assistant/`](../../apps/dashboard/src/features/assistant)).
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
[ADR 0005](../adr/0005-dashboard-react-rewrite.md)). Managed keys carry no scope,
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
[`apps/api/test/dashboard-dewee-router.test.ts`](../../apps/api/test/dashboard-dewee-router.test.ts).
