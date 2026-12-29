# ADR 0018: ChatGPT-plan sign-in as a local-only, gated prototype

- Status: Accepted for a prototype; hosted use is not permitted
- Issue: [#380](https://github.com/bestagentkits/cloud-harness-mcp/issues/380)
- Terms reviewed: 2026-12-29

## Context

OpenAI documents "Sign in with ChatGPT" plan usage for third-party apps, with
[dynamic client registration](https://developers.openai.com/siwc/token-sharing-open-source/sign-in).
The [overview](https://developers.openai.com/siwc/token-sharing-open-source) limits these
documents to open-source and locally hosted apps and sends paid or remotely hosted apps to an
[interest form](https://openai.com/form/sign-in-with-chatgpt-interest/). No approval for
Cloud Harness is on record.

The [self-hosted VM guide](https://developers.openai.com/siwc/token-sharing-open-source/self-hosted-vms)
describes moving a locally obtained sign-in of an open-source app to a VM, and states that
per-host usage attribution and revocation are not yet available for such sessions. It does not
say that an internet-facing service which lends the plan to remote agents is eligible. We read
that case as remotely hosted.

## Decision

1. **Hosted deployments are refused.** The gate in
   [`eligibility.ts`](../../apps/runner/src/chatgpt-oauth/eligibility.ts) is closed by default,
   needs an explicit flag and a `local` declaration, and rejects multi-user auth modes and
   non-loopback public hosts. No setting or deployment profile opens it for a hosted instance.
   Recording an approval or an eligibility change is a reviewed code change.
2. **The documented route only.** The adapter calls `auth.openai.com` and
   `api.openai.com/v1` and registers under this app's own name. It does not use
   `chatgpt.com/backend-api`, another client's ID, session files or cookies. The route Dewee
   uses is not evidence that it is permitted.
3. **A separate credential.** Tokens are not model provider credentials: they live in their own
   runner-owned database, encrypted with the secret keyring and bound to the principal. They
   never enter a gateway snapshot, a container, the browser or an MCP result.
4. **An operator CLI is the only surface.** `cloud-harness chatgpt` signs in, lists models,
   runs one bounded check and disconnects. There is no Dashboard page: the Dashboard exists
   only in `cloudflare-access` mode, which the gate refuses.
5. **The Model Gateway is not connected yet.** See below.

## Model Gateway and Pi compatibility

A Pi request cannot go to this route unchanged: it carries `max_output_tokens` and top-level
`tools`. [`toPlanRequest`](../../apps/runner/src/chatgpt-oauth/responses.ts) rewrites it, and
[a test](../../test/integration/chatgpt-plan-pi-compat.test.ts) checks a request captured from
the real Pi provider.

Connecting the gateway needs more than that rewrite, and is deferred:

- The gateway always sends `max_output_tokens`, its only hard output bound. This route rejects
  the field, so a lease could be charged but not capped per request.
- Plan usage has no token price and no quota endpoint. Cost budgets would need a notional price.
- Access tokens last one hour, so the gateway snapshot needs a refresh and resync cycle.

## Capability matrix

"Tested" means against a stand-in provider. Nothing here has run against a real account.

| Capability | State |
| --- | --- |
| PKCE sign-in, issued client ID, ID token validation | Tested |
| Refresh rotation under concurrency and restart, revocation | Tested |
| Streamed text, function tool calls, streamed failures | Tested |
| Pi request shape after rewriting | Tested; acceptance by the provider unknown |
| Account-specific model list | Tested against the documented shape |
| Output token cap | Not available on this route |
| Remaining quota | Not reported; the user checks ChatGPT Settings, Usage |
| Pi agent runs through the Model Gateway | Not implemented |
| Account pools and failover | Excluded ([ADR 0016](0016-runtime-accounts-and-quota-aware-admission.md)) |

## Consequences

- A change of `SECRET_KEYRING` is not covered by `secrets:rekey` for this database. Keep the
  old key version, or delete `chatgpt-oauth.db` and connect again.
- The gate cannot see where a machine is. Declaring a remote server `local` is a false
  statement by the operator, not a supported configuration.
