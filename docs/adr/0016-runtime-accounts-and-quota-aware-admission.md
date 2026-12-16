# ADR 0016: Runtime Accounts, Pools and Quota-Aware Admission

- **Status:** Proposed
- **Date:** 2026-12-16
- **Related Issues:** Issue #717 owns this decision. Issue #416 owns the
  canonical mission, session, run, attempt, command and event lifecycle, and
  the runtime registry it shipped in PR #842. Issue #397 owns the native
  Claude Code and Codex adapters, their official authentication and safe
  upgrades; its own ADR is written separately and this ADR refers to it by
  issue number only. Issue #726 owns recovery orchestration at the run/attempt
  boundary, #540 owns lease and reservation accounting, #727 owns cumulative
  mission budgets, #682 owns durable checkpoints and handoff, and #681 owns the
  React Dashboard. Per the #416 ownership map, the `CredentialBroker` is owned
  by #397, including the run-time resolution of account credentials; #688 owns
  the general scoped secret broker and optional AK Vault references, which
  this ADR does not use for account credentials. Issue #380
  owns the separately gated ChatGPT-plan inference path through the Model
  Gateway, which this ADR leaves unchanged. This ADR does not restate or
  replace any of those.

## Context

The approved decision brief on Issue #717 (2026-11-30, extended 2026-12-04)
makes CloudHarness a self-hosted-first multi-runtime harness: Pi Coding, Pi
Durable, and the official Claude Code and Codex native runtimes, driven by
external MCP clients and by Dashboard chat through one control plane. Owners
connect their own authorized accounts; credentials stay on their
infrastructure.

Today the harness has no notion of a provider account. The runtime registry in
[`apps/runner/src/agent-runtime-registry.ts`](../../apps/runner/src/agent-runtime-registry.ts)
answers "may a new agent start on this engine on this instance"
(`admit(kind)` checks `capabilities.enabled`). The Model Gateway
([`apps/model-gateway/src/gateway.ts`](../../apps/model-gateway/src/gateway.ts))
binds a model profile to exactly one `credentialId`
([`packages/contracts/src/model-profile-schemas.ts`](../../packages/contracts/src/model-profile-schemas.ts))
and reserves budget for a single upstream attempt. The policy gate
([ADR 0006](0006-policy-governed-coding-agents.md)) governs what an admitted
agent may do, not which account pays for it. Nothing records which identity a
run used, what quota that identity has left, or why a run could not start.

The trust model stays the one in the [security model](../security-model.md):
a private, single-owner (or trusted-team) harness, not a hostile multi-tenant
sandbox.

## Owner decision recorded

On 2026-12-16 the owner confirmed provider-supported use of Claude Code and
Codex subscriptions as runtime accounts for this single-owner harness
([owner decision on #717](https://github.com/bestagentkits/cloud-harness-mcp/issues/717#issuecomment-7772355887)).
The owner had confirmed this earlier during the DevBox work. This ADR records the
decision; it does not quote or interpret vendor terms. It covers the owner's
own subscriptions on the owner's own self-hosted instance only. Hosted or SaaS
subscription use, subscription pooling or resale, and any use that defeats a
provider-imposed limit stay out of scope and disabled.

## Decision

### 1. Identity model

The harness keeps these concepts distinct and never derives one from another:
external MCP client, CloudHarness principal, provider, runtime kind, auth mode,
**AccountConnection**, credential version, **AccountPool**, model profile
revision, mission, runtime session, run and attempt.

An **AccountConnection** is provider-neutral metadata:

- opaque `connectionId`, `provider`, the runtime kinds and auth mode it serves;
- ownership: `personal` (one principal) or `organization` (with optional
  project or workspace scope);
- status (`active`, `auth_required`, `revoked`, `disabled`), a monotonically
  increasing grant revision, `lastVerifiedAt`, observed plan only when the
  provider reports it reliably, permitted use, and a redacted display label.

It never holds a secret. Credential material lives where the auth mode
requires:

| Auth mode | Runtimes | Where the credential lives |
| --- | --- | --- |
| Auth mode | Runtimes | At rest | At run time |
| --- | --- | --- | --- |
| API key | Model Gateway profiles (Pi), Claude Code, Codex | The existing runner-local encrypted model credential store, referenced by `credentialId`. | Resolved by the runner's `CredentialBroker` (#397) and held by the Model Gateway, which injects it upstream. The key never enters an agent container or workspace executor; the CLI talks to the gateway with a run-scoped, non-provider token. |
| Native subscription login | Claude Code, Codex | The provider CLI's own credential home, isolated per owner, connection and runtime in runner-managed state. The harness never reads, copies, exports or transfers it. Refresh is provider-managed. | Mounted only into the agent runtime container running that connection's own session. See Section 1a. |
| Organization/service credential | Any runtime the provider allows | The encrypted store, granted to members through existing RBAC; admins govern grants but cannot read or impersonate a personal credential. | As API key. |

### 1a. Native subscription login is a second owner opt-in credential exception

Today the [security model](../security-model.md) and `AGENTS.md` allow exactly
one credential inside an executor: the operator-created `GH_TOKEN` or
`GITHUB_TOKEN` runtime secret. A native subscription login cannot stay behind
the gateway, because the provider CLI authenticates itself. This ADR therefore
introduces a second, explicit owner opt-in exception, analogous to the GitHub
one:

- off by default, enabled per provider by the owner on a self-hosted instance;
- one isolated credential home per connection, mounted only into the agent
  runtime container running that connection's session; never into a workspace
  executor, another connection's or member's session, logs, traces, results,
  exports, MCP arguments, Global Secrets or the browser;
- blast radius stated honestly: repository-controlled code that runs inside
  that agent container can read the login for the session's lifetime, so the
  owner accepts that exposure for repositories they run with it.

Phase 6 updates the `docs/security-model.md` exception and the `AGENTS.md`
safety-critical invariants in the same PR, and cannot ship without that
update.

### 2. Personal and Team ownership

A personal connection is usable only by its owner, in the workspaces and
projects the owner selects. A Team member brings their own personal
connection and authorizes their own sessions. Organization credentials can be
granted per project under RBAC. There is no cross-member fallback, and several
connections exist to represent distinct authorized identities or scopes, never
to pool personal subscriptions around a usage limit. Removing a member or
revoking a grant bumps the grant revision, which every later admission
re-checks.

### 3. Pools

An **AccountPool** is opt-in. It has an owner, scoped grants, an allowlist of
connection IDs, an ordered preference (a subset of the allowlist), an optional
strict pin, compatibility constraints (model, protocol, capabilities, data
policy), billing class, budget reference and a generation. A model profile
binding becomes a backward-compatible discriminated union: the existing
single `credentialId` or a `poolId`. Existing profiles stay valid and behave
exactly as today. The default selection is manual or strict priority with
session affinity; load-balancing strategies are later and never override a
pin. Two keys of the same organization or project are not assumed to have
independent quota.

### 4. Eligibility and admission

Admission evaluates candidates deterministically and produces either an
admitted candidate or a reason. It runs in this order and stops at the first
failure:

1. **Runtime** — `AgentRuntimeRegistry.admit(kind)`: the engine exists and is
   enabled. Account admission never bypasses or duplicates this check.
2. **Principal and grant** — the acting principal owns or is granted the
   connection or pool for this workspace and project at the current grant
   revision.
3. **Provider eligibility** — the connection's auth mode is supported for this
   runtime kind and version and permitted on this instance (Section 7 flags).
4. **Compatibility** — model, protocol, capability and data policy match.
5. **Budget** — internal spend and compute budgets from #540 and #727. This
   ADR consumes their decision and keeps no ledger.
6. **Health and quota** — connection health, circuit state and the freshest
   quota observation (Section 5).
7. **Preference** — strict pin first, then pool order. A pin that fails any
   earlier step denies; it is never silently replaced.

Admission runs after the runtime registry and before any container exists.
Evaluation alone has no side effects; admission commits only by taking the
existing #540 lease reservation (today the gateway lease registry,
`apps/model-gateway/src/lease-registry.ts`). That reservation is the single
atomic point: it compare-and-sets the evaluated connection's grant revision
and pool generation together with the capacity and budget reservation, and
refuses with the account reason if either changed. No second lock or store is
added. The ADR 0006 policy gate is unchanged and still governs every tool call
of the admitted run; account admission grants no tool capability and the gate
grants no account. The admitted connection, grant revision, pool generation
and the quota observation used are pinned on the attempt for attribution.

A native session is pinned to its owner, connection and runtime for its whole
life. Continuing it on a different identity or runtime is not admission; it is
an explicit, owner-approved checkpoint handoff owned by #682 and #726.

A read-only **route preview** runs the same evaluation with per-candidate
reasons, without upstream calls, credentials, any grant or any reservation; it
is fully side-effect-free and does not promise the later admission.

### 5. Quota and health signals

A quota observation is normalized as scope (account, model or organization),
window type and duration (for example five-hour or weekly, where officially
exposed), used and remaining when available, `resetAt`, `source`,
`observedAt`, freshness and confidence. Sources are limited to
provider-supported interfaces: documented response headers, documented usage
APIs, and the native CLI's own status output. No undocumented endpoints,
client impersonation or token import. Missing or stale data is `QUOTA_UNKNOWN`,
never zero and never unlimited; admission labels an unknown-quota candidate
rather than refusing or preferring it. Polling is bounded and honors provider
retry hints. External quota is independent of internal budgets.

This ADR defines no lifecycle status and no canonical reason registry. Run
and attempt statuses, including any waiting-for-quota state, and the shared
reason contract belong to #416; budget refusals belong to #540/#727; policy
denials belong to ADR 0006; stream interruption and recovery belong to #416
and #726. The following account- and provider-specific reasons are
**proposals to the #416 reason registry**, to be adopted there rather than
defined in parallel: `AUTH_REQUIRED`, `REVOKED`, `QUOTA_LOW`,
`QUOTA_EXHAUSTED`, `RATE_LIMITED`, `BILLING_EXHAUSTED`, `REQUEST_INVALID`,
`MODEL_UNAVAILABLE`, `PROVIDER_UNAVAILABLE`, `QUOTA_UNKNOWN`. Elsewhere in
this ADR, a reference to a status or a non-account reason means the #416,
#540/#727 or ADR 0006 code. Health is tracked per provider (circuit
breaker), per connection (cooldown) and per model (lockout), persisted with
bounded size. Local cancellation, invalid requests and adapter faults never
change upstream health. A short rate limit is backoff, not exhaustion.

### 6. Gateway pre-commit failover

For API inference through the Model Gateway only, a pooled request may retry
or fail over to the next admitted candidate when the upstream failed **before
any byte was committed downstream** and the failure class allows it
(`RATE_LIMITED`, `PROVIDER_UNAVAILABLE`, connection-scoped `AUTH_REQUIRED`).
This requires separating upstream failure classification from downstream
response commitment, which the gateway does not do today. Attempts, deadline
and cancellation are capped. Each attempt is charged conservatively, including
unknown usage, and budget never resets on a connection change. Provider
stateful references and cache handles are not replayed across accounts.
After commitment, an interruption is reported with the #416 stream
interruption reason and goes to checkpoint and reconcile (#726), never
automatic replay. Native subscription sessions never fail over: exhaustion
yields the #416 waiting-for-quota or blocked status, and continuing elsewhere
is the explicit handoff in Section 4. The #380 ChatGPT-plan gateway OAuth path
is not pooled and never a failover target; pools and failover do not touch
it.

### 7. Rollout

Everything ships behind default-off instance flags, owned by the config
schemas when they land:

- account connections and admission (off: today's behavior, the registry's
  `admit` alone);
- pools (off: profiles bind only a `credentialId`);
- gateway pre-commit failover (off: single attempt);
- native subscription auth mode per provider (off: native runtimes accept only
  API keys). It is enabled only on a self-hosted instance and only after the
  open questions below are closed for that provider and CLI version. It is
  independent of the #380 ChatGPT-plan gateway gate, which is not a
  prerequisite for native Codex login and is unchanged here.

With every flag off, the contracts, Pi behavior and all existing tests are
unchanged. Unknown connection or pool records written by a newer release are
treated neutrally on rollback, as the registry does for unknown runtime kinds.

## Failure modes

| Failure | Behavior |
| --- | --- |
| Credential revoked or expired mid-run | Attempt ends with proposed reason `REVOKED` or `AUTH_REQUIRED`; connection marked; no other identity used automatically. |
| Quota exhausted (subscription) | #416 waiting-for-quota status after #682 checkpoint; compute released where safely recoverable; resume on the same connection after reset or reauthorization. |
| Quota data unknown or stale | Admitted and labeled `QUOTA_UNKNOWN`; never treated as exhausted or unlimited. |
| Concurrent admissions racing on one connection, or a grant change between evaluation and commit | The #540 lease reservation compare-and-sets grant revision and pool generation with the capacity reservation; the stale admission is refused with the account reason and takes no lease. |
| Member removed or grant revoked | Grant revision bump denies new admissions; running attempts are stopped at the next safe boundary by #726. |
| Upstream error after stream commitment | #416 stream interruption reason; checkpoint and reconcile; no replay. |
| Effects unknown or checkpoint invalid | Stop for owner review; never replay. |
| Strict pin unavailable | Deny with the pin's reason; no silent substitution. |
| Request invalid or context too long | `REQUEST_INVALID`; health untouched; no failover. |

## Open questions (provider-specific, unverified here)

These are not decided by this ADR. Each must be verified against the
provider's current primary documentation (and, where needed, written
permission) for the exact CLI version before its flag can be enabled, and the
result recorded in the implementation PR with the source link and date.

1. **Claude Code headless use of subscription login.** Whether non-interactive
   (`-p`/SDK) runs authenticated by a Pro/Max subscription login are permitted
   for a self-hosted automation harness, and any concurrency limit per
   account. Verify on the Claude Code authentication and legal-and-compliance
   pages listed in #717.
2. **Codex headless use of ChatGPT sign-in.** The same question for
   `codex exec` with ChatGPT-plan sign-in, and whether device-code login is
   the supported path on a headless host. Verify on the Codex documentation
   and the OpenAI token-sharing guidance listed in #717.
3. **Officially exposed quota interfaces.** Whether each provider documents a
   usage endpoint, response headers or CLI status output for the five-hour and
   weekly windows, and the fields' semantics. Until verified, subscription
   quota is `QUOTA_UNKNOWN` and only reported failures are classified.
4. **Revocation and logout semantics.** Whether the CLI exposes a documented
   logout or token revocation and how a server-side revocation surfaces, so
   disconnect can be proven. Verify by documentation plus a harmless canary on
   an owner-authorized account.
5. **Credential storage location per CLI version.** Where each CLI keeps its
   login so per-connection isolation can mount it; owned with #397 and
   verified against that CLI's documentation for the pinned version.
6. **Organization credentials.** Whether a provider allows a Team or
   organization API key to be shared across members through RBAC.

## Implementation plan

Each phase is its own PR into `dev`, off by default, and must keep
`npm run verify` (or the documented Windows targeted suites) green with no Pi
regression.

| Phase | Scope | Acceptance checks |
| --- | --- | --- |
| 1. Contracts | AccountConnection, AccountPool, quota observation and admission-decision schemas, with the account reasons proposed to the #416 reason registry, in `packages/contracts`; discriminated `credentialId`/`poolId` profile binding. | Schema tests; every existing profile fixture parses unchanged; no secret field in any schema; no lifecycle status or non-account reason defined outside #416; contract docs and skill references updated together. |
| 2. Store and lifecycle | Runner-side connection and pool repository reusing the encrypted credential store; connect, preflight, reconnect, disconnect and revoke for API-key mode; grant revisions and Personal/Team RBAC. | Negative tests for cross-owner, cross-project, removed-member and revoked-grant access; redaction tests over logs, traces, results and exports; flag off leaves behavior unchanged; rollback test: connection and pool records written with the flag on are read with the flag off and by the previous release's schema without failing, are ignored neutrally, and leave legacy single-credential profiles working; API keys proven absent from agent containers and executors; `docs/security-model.md` updated for where API-key secrets live at run time. |
| 3. Admission | Deterministic admission after `AgentRuntimeRegistry.admit`, consuming #540/#727 decisions; read-only route preview; attribution pinned on the attempt. | Ordered-check fixtures for each reason code; strict pin never substituted; unknown quota labeled; two concurrent admissions on one connection with its grant revoked between evaluation and commit grant exactly one lease and refuse the stale one with `REVOKED`, with no lease left behind; two concurrent admissions on a connection with capacity one grant exactly one; preview performs no upstream call and no reservation. |
| 4. Quota and health | Normalized observations from documented sources only, bounded polling, circuit breaker, cooldown and model lockout with bounded persistence. | Fixtures for five-hour and weekly windows, stale and unknown, reset, throttling versus exhaustion, local cancellation not poisoning health. |
| 5. Gateway pre-commit failover | Split upstream classification from downstream commitment in the Model Gateway; capped pre-commit failover inside a pool. | Fault injection proves no retry after first committed byte, conservative per-attempt charging, no budget reset, no cross-account stateful replay; legacy single-credential path unchanged. |
| 6. Native subscription mode | Per-provider flag enabling native login for #397's adapters with per-connection isolated credential homes; #416 waiting-for-quota integration with #682/#726. | Same PR updates the `docs/security-model.md` executor-credential exception and the `AGENTS.md` safety-critical invariants for Section 1a, and the phase cannot ship without it; credential home mounted only into that connection's agent container, proven absent from workspace executors, other sessions, logs, traces, results and the browser; open questions closed for that provider and version with cited sources; owner-authorized harmless canary; no credential copy between connections; exhaustion checkpoints and resumes on the same connection only. |
| 7. Dashboard and MCP surfaces | #681 settings, connection list, quota/freshness and blocked reasons; MCP discovery and status return opaque IDs and reason codes. | Team isolation in UI and MCP projections; React parity rules from ADR 0005; user docs and docs-site updated. |

## Consequences

- One admission path explains every account decision with a stable reason
  code, and every attempt records the identity and quota evidence it used.
- The registry stays the authority on engines, the policy gate on tool calls,
  and #540/#727 on spend; this ADR adds only the account dimension.
- Subscription runtimes stay disabled until their provider questions are
  answered with evidence, so API-key native runtimes are never blocked on them.
- The gateway gains complexity (commitment tracking) only behind a flag and
  only for pools.
