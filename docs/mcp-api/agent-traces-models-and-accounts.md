# Agent traces, models and runtime accounts

Part of the [MCP usage and tool semantics](../mcp-api.md).

## Agent traces

When the operator sets `AGENT_TRACES_ENABLED=true`, every agent run also
writes one durable trace: an `agent_run` span, one span per model call and
tool call, `budget` spans (the cost reservation, the gateway lease issue, a
run limit that ended the run, and the settlement against the reservation),
and a `gateway` settlement span. The `hook` span kind is reserved: workspace
lifecycle hooks run only on commit, finalize, checkout, and workspace open,
and no operation an agent can reach runs one, so no agent run emits it. A spawn
refused by a spend policy creates no agent and therefore no trace. Four
read-only, idempotent tools
read them: `agent_traces_list`, `agent_trace_get`, `agent_trace_spans`, and
`agent_trace_export`. Input and result shapes are owned by
[`packages/contracts/src/agent-traces-api.ts`](../../packages/contracts/src/agent-traces-api.ts);
storage, cursors, and retention by
[`apps/runner/src/agent-trace-store.ts`](../../apps/runner/src/agent-trace-store.ts);
event-to-span mapping by
[`apps/runner/src/agent-trace-recorder.ts`](../../apps/runner/src/agent-trace-recorder.ts).

- **Scope.** Reads are bound to the caller's principal and are independent of
  any workspace: a trace outlives its workspace until retention removes it.
  Another principal's trace is `NOT_FOUND`, indistinguishable from a missing
  one. With traces disabled every tool returns `FEATURE_DISABLED` (409).
- **Cursors.** List and span cursors are opaque `tc1.` tokens bound to the
  caller and the exact filter set; reusing one with other filters is
  `INVALID_INPUT`. The list is keyset-paged by start time and trace ID, so
  traces written during a walk never shift or duplicate a page. A cursor whose
  anchor trace was removed by retention or the per-principal quota fails with
  `TRACE_EXPIRED` (410) and `resumeAction: "restart_without_cursor"`; reading
  an expired trace directly is also `TRACE_EXPIRED`.
- **States.** A trace is `RUNNING` until the agent ends, then takes the
  agent's terminal state: `COMPLETED`, `FAILED`, `CANCELLED`, `TIMED_OUT`,
  `EXPIRED` (model lease expired), or `INCOMPLETE` (a runner restart ended the
  run; `INTERRUPTED` agents map to `FAILED` with `runtime_exited`). Spans the
  run never closed read `UNKNOWN`. Spans past the per-trace cap are dropped
  behind a single truncation marker with `truncated: true`.
- **Coverage.** `coverage` describes data completeness, not the outcome. It is
  `"partial"` when the run was interrupted by a runner restart, recording
  degraded, the span cap truncated the trace, a model call reported no usage,
  any span ended `UNKNOWN`, no gateway settlement arrived, or the settlement
  counted requests without usage; otherwise `"full"`. A failed or cancelled run
  whose every span closed with usage is `"full"`.
- **Tokens.** `tokens.prompt` is uncached input on every path; the whole prompt
  is `prompt + cacheRead + cacheWrite`. When no runtime usage was reported the
  totals fall back to the gateway settlement with its cached share removed;
  `reconciliation.gateway.promptTokens` keeps the gateway's own total.
- **Nulls and percentiles.** A figure that was not observed is `null`, never
  `0`. Model-call p50/p95 and time to first token are nearest-rank
  percentiles over spans that have the timestamps; with no samples they are
  `null`. Per-profile cohorts report percentiles only at 20 or more traces and
  `insufficient_sample` otherwise. The list `summary` is computed only for a
  first page (no `cursor`) unless `includeSummary: false`; otherwise it is
  `null`. Its `costMicros` is `null` when no trace in the window has a known
  cost.
- **Spans** are returned in recording order (span sequence), not start time.
- **Coding automations.** The trace of an agent a coding automation started
  carries the run's `workflowId` (filterable in `agent_traces_list`), and each
  brokered action adds an `action` span with its decision, reason code and
  receipt state; when the gate consulted the execution-risk advisor, a
  `decision` span under it names the Decision Plane id, the advisor's effect,
  risk and confidence. A held step that waits for the owner adds an `approval`
  span when it is requested and another when it is approved, denied or
  expires. The runner verifies, commits, pushes and opens the pull
  request after the agent ends, so those spans are appended to a trace that is
  already terminal; a finished trace's span list can still grow. The receipts
  themselves are on the Dashboard Automations run page, read through the
  runner's `workflow_get` newest first and keyset-paged by `actionsCursor`
  ([`packages/contracts/src/automations-api.ts`](../../packages/contracts/src/automations-api.ts)).
- **Error classes.** A failed model call carries a bounded `errorClass`. A
  Model Gateway budget refusal is `budget`, recognised by the gateway's
  structured refusal code `budget_exceeded` (owned by
  [`apps/model-gateway/src/budget.ts`](../../apps/model-gateway/src/budget.ts)),
  and, unless the run already recorded another limit, the run's
  `budget.limit` span with `limit: "model_budget"`. Provider throttling, including a provider quota
  429, stays `rate_limit`. A native login's exhausted subscription usage is
  recorded as `rate_limit` only on a model call that is still open. Claude Code
  reports it after closing its turn, so it usually adds no trace span; the
  run's `FAILED` reason carries it instead. Raise the agent's budget for the first; wait and
  retry for the second. A stream the gateway cuts off at the reserved output
  cap ends with an in-band SSE `error` event carrying `model_bound_exceeded`
  ([`apps/model-gateway/src/upstream.ts`](../../apps/model-gateway/src/upstream.ts)),
  so the run ends `LIMIT_EXCEEDED` rather than as a dropped connection.
- **Reconciliation.** When the agent ends, model-call span sums are compared
  with the agent usage ledger. Tokens must match exactly; cost may differ by a
  tolerance of one micro-dollar per model-call span (per-call rounding). A
  mismatch is `unreconciled` with machine-readable reasons; the gateway
  settlement is reported alongside for comparison. Every tool result is
  validated against its strict result schema in the runner before it is
  returned; a result outside the contract fails closed as `INTERNAL_ERROR`.
- **Export.** `agent_trace_export` returns a bounded document in the result
  (`json`, `csv`, or `otlp-json`), with `truncated` when it hit its size
  bound. It is pull-only: the harness never pushes traces to a collector. The
  Dashboard serves the same export as a download.

## Model setup and spend

Eight tools let a client choose a model for `agent_spawn` and prepare its
profile: `model_provider_list`, `model_catalog_search`,
`model_connection_verify`, `model_profile_list`, `model_profile_validate`,
`model_profile_create`, `model_profile_update`, and the read-only
`model_spend_summary`. They are scoped to the caller's principal and run in
the runner on the same control service as the Dashboard's model routes, so
the catalog cache, the per-principal connection-check rate limit, the
revision plan, and the gateway sync are shared. Inputs and the strict result
schemas are owned by
[`packages/contracts/src/model-tool-schemas.ts`](../../packages/contracts/src/model-tool-schemas.ts);
the runner parses every result against its schema before returning it, so a
field the schema does not list, such as key material, fails the call instead
of reaching the client. Local stdio mode refuses them with `INVALID_INPUT`,
because profiles live in the remote runner.

The Dashboard keeps the owner's decisions:

- **No key, lifecycle, or policy tool.** Credentials are added, rotated, and
  deleted only on the Dashboard; `model_provider_list` returns their
  metadata, never a key. No tool activates, disables, or deletes a profile,
  refreshes the catalog, or changes a spend policy.
- **Created disabled.** `model_profile_create` always saves a `DISABLED`
  profile (`activation: "dashboard_required"`), which the gateway does not
  serve until the owner activates it. `model_profile_update` keeps the
  profile's status.
- **Escalations need the owner.** An update that would move the profile to
  another credential, raise a token or cost limit, lower a price that is not
  catalog-verified, carry override prices to another model or credential, or
  widen proxy operations, and any save that would use a Custom upstream URL
  that none of the principal's profiles on that credential uses, is refused
  with `OWNER_APPROVAL_REQUIRED` (403, not retryable,
  `resumeAction: "dashboard:models"`), whatever the profile's status. The rules are owned by
  [`apps/runner/src/model-profile-guard.ts`](../../apps/runner/src/model-profile-guard.ts)
  and are applied inside the save's transaction, so nothing is written; the
  refusal is audited separately as `model_profile.change_refused` with the
  actor `mcp`. A draft `model_connection_verify` with an unbound Custom
  upstream URL is refused the same way before any request is sent, and audited
  as `model_connection.refused`. `model_profile_validate` reports the same
  escalations without writing, and the Dashboard can save every one of them.
- **Model options are not escalations.** Turning `thinkingLevel` or
  `imageInput` on or off raises no limit or price: thinking and image input
  are charged against the profile's unchanged token and cost limits, so an
  update that changes only them is allowed.
- **A create has no baseline.** The other rules compare a change with the
  profile's current revision, so only an unbound Custom upstream can refuse a
  create: its limits, override prices, and proxy operations are what the
  client chose. Dashboard **Activate** approves that whole MCP-authored
  revision, so the owner reviews them before activating.
- **Idempotency and generations.** Create and update require an
  `idempotencyKey`. The record is keyed by principal, tool, and key, bound to
  a SHA-256 fingerprint of the rest of the input, written in the save's
  transaction, and kept for 24 hours: the same key and input return the first
  result with `replayed: true`, and the same key with other input returns
  `CONFLICT`. A refused or failed call records nothing, so its key can be
  reused. Replaying an update of an `ACTIVE` profile also resyncs the gateway
  when its snapshot is behind, so a retry heals a sync lost after the commit.
  A save whose draft check could not be kept after the commit still succeeds;
  its result, and every replay of it, then omits `lastVerification`. Update also requires `expectedGeneration`; a moved generation
  returns `CONFLICT`, recovered by re-reading `model_profile_list`.
- **Default model profile.** <a id="default-model-profile"></a>The owner may
  name one active saved profile as the default for `agent_spawn` calls that
  omit `profileId`. It is set only on the Dashboard Models page (BFF
  `GET`/`PUT /api/v1/agent-model-default-profile`, generation-guarded, audited
  as `model_default_profile.set` or `model_default_profile.cleared` with the
  actor `dashboard`) and cleared when its profile is deleted, which is audited
  as `model_default_profile.cleared` in the same transaction;
  `model_profile_list` reports it read-only as `defaultProfileId`. With no
  default, or a default that is no longer active, such a spawn fails closed
  with `INVALID_INPUT` and `resumeAction: "dashboard:models"`, whose
  remediation points at `/dashboard/models` and suggests
  `model_profile_list`; it is never routed to another profile or a static
  profile.
- **Audit.** Saves and connection checks are audited with the actor `mcp`;
  reads are not audited. Audit details name the route, limits, and price
  source, never a key, price, or URL path.

`model_spend_summary` returns the same body as the Dashboard's spend route:
the UTC day and month windows (settled, reserved, and unreconciled estimates)
and the policies that bound them, optionally narrowed to one `period`.

## Runtime accounts

`runtime_account_list` (read-only, idempotent) lists the caller's runtime
account connections for the managed CLIs. It runs on the same control service
as the model tools above, and its strict result schema
(`RuntimeAccountListResultSchema` in
[`packages/contracts/src/runtime-accounts-api.ts`](../../packages/contracts/src/runtime-accounts-api.ts))
is enforced before it returns. Each account has these fields:

- an opaque `connectionId`, which is what `agent_spawn.accountConnectionId`
  takes (an API-key account only with
  [account admission](#runtime-accounts-and-admission) on);
- `provider`, `runtimeKinds` and `authMode` (`api-key` or
  `native-subscription`);
- `credentialId`, the id of the stored key behind an API-key account, never
  the key itself;
- `status`, `grantRevision`, `lastVerifiedAt` and `displayLabel`.

`nativeSignIn` says, per CLI, whether native sign-in is `available`,
`disabled` on this instance or `unsupported` by the pinned CLI. Another
principal's accounts are never listed, and the result never names the owner.
Optional `runtime` filters by runtime kind.

`health` reports each listed account's upstream health for the caller (ADR
0016 section 5). It is tracked only while the owner enabled
[account admission](#runtime-accounts-and-admission); otherwise `tracking` is
`false` and `accounts` is empty, which means unknown, never healthy. Each entry
(`RuntimeAccountHealthViewSchema`) carries:

- `standing`: the account reason a new spawn on it would be refused with by
  its status, native sign-in flag, cooldown, provider circuit or a fresh
  exhausted quota window, `QUOTA_UNKNOWN` when nothing refuses it but no fresh
  window is known (admitted and labelled), or `null`. It is computed without a
  model, project, budget or reservation, so like the route preview it does not
  promise a later admission;
- `cooldownUntil` after a reported rate limit (backoff, not exhaustion);
- `circuit`: the caller's own provider circuit (per principal and provider,
  per account for a custom endpoint) with `state`, the recent `failures` and
  `openUntil`;
- `quota`: every stored window (`scope`, `model`, `windowType`,
  `windowSeconds`, `used`, `remaining`, `unit`, `resetAt`, `source`,
  `observedAt`, `freshness`, `confidence`, `exhausted`). Unknown numbers stay
  `null`. A native Claude Code login's exhausted-usage evidence is an
  `account` window from `cli-status` with `remaining: 0` and no `resetAt`.

The breaker's internal key and the run that last failed are never returned.
Account pools and gateway pre-commit failover attempts are not listed yet:
neither has a production producer
([#887](https://github.com/bestagentkits/cloud-harness-mcp/issues/887)).

No MCP tool creates, signs in, revokes or deletes an account. Those are owner
actions on the Dashboard Runtime accounts page
(`/dashboard/settings/runtime-accounts`), through the BFF routes listed in
the [parity matrix](../dashboard-parity-matrix.md):

- An API-key account references a stored model credential of the same
  provider by id.
- Revoke and delete are fenced on `expectedGrantRevision`. A stale revision is
  `CONFLICT`.
- Revoking stops the agents running on the account.
- A native sign-in is a runner-side device-code flow. Only the verification
  URL and the one-time code reach the browser. The
  [security model](../security/agent-engines-and-accounts.md#native-subscription-login-the-second-owner-opt-in-credential-exception)
  owns its isolation rules.

## Runtime accounts and admission

[ADR 0016](../adr/0016-runtime-accounts-and-quota-aware-admission.md) defines
account connections, account pools, quota observations and admission
decisions. Their schemas live in
[`packages/contracts/src/runtime-accounts.ts`](../../packages/contracts/src/runtime-accounts.ts).
The schemas carry no secret values; a connection only references a stored
credential by id. The account reason codes there are proposals to the run
lifecycle reason registry (#416), not a separate registry.

Account admission is off by default
(`AGENT_RUNTIME_ACCOUNT_ADMISSION_ENABLED`, see
[configuration](../configuration.md#managed-agents)). Off, `agent_spawn` behaves
exactly as described under
[managed CLI engines](agent-sessions-and-engines.md#managed-cli-engines-runtime-codex-claude-code).
On, a spawn that names `accountConnectionId` is
admitted by
[`apps/runner/src/runtime-account-admission.ts`](../../apps/runner/src/runtime-account-admission.ts)
after the runtime registry admitted the engine and the model profile resolved,
and before anything is reserved. The checks run in the ADR's order and stop at
the first failure:

1. Principal and grant. The caller owns the connection, or holds a grant on
   it for the run's project, which the runner derives from the workspace's
   project binding. Anything else is `NOT_FOUND`, exactly like a missing
   connection.
2. Provider eligibility. A native login needs its runtime's native login flag.
3. Compatibility. The connection serves the runtime. An API-key account must
   be the stored credential the selected model profile pays with, because the
   Model Gateway pays with that credential. A grantee of an organization
   account is entitled but cannot be admitted yet and is refused with
   `GRANTEE_NOT_YET_SUPPORTED` (`NOT_SUPPORTED`). Two things are missing: the
   gateway cannot pay with a granted credential, and no shared project model
   puts a grantee's workspace in the account owner's project
   ([#868](https://github.com/bestagentkits/cloud-harness-mcp/issues/868)).
4. Budget. Spend and compute stay bounded by the spawn's own reservation; no
   separate budget decision exists yet.
5. Health and quota. A revoked or disabled connection is refused, one that is
   not signed in needs sign-in, and fresh documented quota evidence with
   nothing remaining refuses until its reset. Missing or stale quota never
   refuses: the admission is labelled quota-unknown. Upstream health comes
   from the model turns of runs already admitted on an account, as
   implemented in
   [`apps/runner/src/runtime-account-health.ts`](../../apps/runner/src/runtime-account-health.ts).
   A reported rate limit puts that account in a short cooldown that grows
   with each consecutive one (`RATE_LIMITED`); it is backoff, never
   exhaustion. A provider circuit (`PROVIDER_UNAVAILABLE`) opens after the
   provider's own 5xx responses in several runs in a row, and only for the
   principal whose runs reported them, on that principal's accounts of the
   provider; a `custom` endpoint's circuit is per account. A success closes
   only that principal's circuit. When the open window ends, admissions
   resume and the next such error reopens it. One run's own retries count
   once. Only a provider 5xx status the Model Gateway itself received on
   the run's lease counts. The runner reads it from the gateway after a
   failed turn, so an error class matched from text, a status the agent
   claims and the gateway's own 502 or 503 never count. A run that does not
   go through the gateway, such as a native-login run, has no such status
   and never opens the circuit. Local cancellation, the harness's own
   budget, invalid requests, network errors and timeouts, adapter faults and
   sign-in or lease refusals never change health. These signals are
   reported by the agent container, so the
   [security model](../security/agent-engines-and-accounts.md#runtime-account-health-signals)
   limits their effect to the principal's own spawns. Quota evidence is kept per
   window, such as a five-hour and a weekly one, and an exhausted window
   refuses until its reset or until the evidence goes stale, even while
   another window has room. A model-scoped window refuses only that model. Health only gates new admissions; it never stops a run
   that was already admitted. No provider quota interface is polled, so
   quota stays unknown unless a documented source reports it. The one such
   source is Claude Code's documented `rate_limit_event`. On a native
   subscription login, a `credits_required` rejection means the plan's
   included usage is spent. It is stored as exhausted account quota with no
   reset time, because the event's reset field has no documented unit. It
   refuses new spawns on that same login with `QUOTA_EXHAUSTED` until the
   evidence goes stale, and a later successful turn on the login clears it.
   Any other rejection is a rate limit. The run that hit the limit ends
   `FAILED` with a fixed reason saying the included usage is exhausted. A
   native login is never failed over or continued on another account. Codex
   documents no such event, so exhaustion on a Codex login is not
   classified. API-key and organization accounts ignore the signal.

A refusal creates nothing. Its error message starts with the account reason:
`REVOKED` (`FORBIDDEN`), `AUTH_REQUIRED` (`AUTHORIZATION_REQUIRED`),
`PROVIDER_UNAVAILABLE` (`FEATURE_DISABLED` when the auth mode is not enabled,
`UNAVAILABLE` and retryable when the provider's circuit is open),
`REQUEST_INVALID` (`INVALID_INPUT`), `QUOTA_EXHAUSTED` (`LIMIT_EXCEEDED`) or
`RATE_LIMITED` (`UNAVAILABLE`, retryable), or `GRANTEE_NOT_YET_SUPPORTED`
(`NOT_SUPPORTED`).
The spawn reservation re-evaluates the caller's entitlement in the same
transaction that takes the run's lease: ownership or the project grant, the
status, and the credential matched. A lost entitlement is refused with its
reason. A grant revision moved by an unrelated change is not a refusal; the
current revision is pinned. A change only a fresh evaluation can decide, such
as a re-pointed credential or a changed pool, is a retryable `CONFLICT`. A
refusal leaves no row or lease. The account is checked again at launch. Each
admitted run pins its connection, grant revision and project runner-side.
Revoking the connection ends every run admitted on it, also after the owner
turned admission off. Revoking a member's project grant would end only that
member's runs in that project, but no grantee run can be admitted yet. None of this is
part of a tool result yet. Pools and the read-only route preview exist
runner-side, but no tool or model profile selects a pool yet.

## Repository guidance bootstrap

Repositories ship guidance for coding agents (`AGENTS.md`, `CLAUDE.md`,
`REVIEW.md`, `DESIGN.md`, client rule directories, and similar). Two consumers
need the same answer to "which of these apply", so one selection owns it:
[`packages/contracts/src/repository-guidance.ts`](../../packages/contracts/src/repository-guidance.ts)
decides precedence, explicit overrides, duplicate suppression, bounds, and the
composed block. The worker's `INSTRUCTION_CANDIDATES` in
[`worker/harness-worker.mjs`](../../worker/harness-worker.mjs) owns which paths are
discovered and which client each targets.

- **Managed agents.** `agent_spawn` places the applicable guidance in the
  agent's first message, in a delimited untrusted block ahead of the caller's
  task, which is carried byte-for-byte. `repositoryContext` selects the client
  family (`none` sends the task alone); the omitted default is set in
  [`apps/runner/src/agent-manager.ts`](../../apps/runner/src/agent-manager.ts) and
  is deliberately not a schema default, so existing callers' idempotency
  payloads are unchanged. The block is bounded and truncated deterministically
  rather than dropped. Because the model gateway reserves one input token per
  request byte and every turn re-sends the first message, guidance and task
  together take at most a quarter of the agent's `maxInputTokens`; raise that
  budget, or pick a narrower `repositoryContext`, when guidance is skipped
  with `context-budget`. The report is charged to `maxOutputBytes` like any log
  event, so with a very small output budget it shrinks to counts or is omitted
  rather than ending the agent. What was injected, skipped, or cut is recorded as a
  `repository_context` event in `agent_logs`, with paths and digests but never
  content. Guidance is composed before any model lease or container exists: if
  it cannot be scanned the agent fails closed (`FAILED`, with a terminal reason
  suggesting a retry or `repositoryContext: "none"`) instead of starting
  without guidance.
- **External clients.** A fresh `workspace_open` result carries a content-free
  `repositoryContext` summary. It is best-effort: a scan failure never fails
  the open, and an idempotent replay includes it only while the runner still
  holds the snapshot. To act on guidance, call `workspace_context` with the
  client's own `clientProfile` and read the active paths.
- **One decision.** `workspace_context` instruction items report
  `activeForClient` and, when inactive, an `inactiveReason`
  (`not-targeted`, `unreadable`, `overridden-by:<path>`, `duplicate-of:<path>`)
  from the same selection the bootstrap uses, so the manifest and an agent's
  first message cannot disagree. Rule-directory files target only the client
  that reads that directory, and client configuration such as
  `.aider.conf.yml` is listed but never read into an agent's context.
- **Snapshot reuse.** The runner caches one digest-addressed snapshot per
  workspace generation and reuses it while a stat fingerprint of the candidate
  files is unchanged; any guidance edit causes a rescan before the next spawn.
  A scan that hit its deadline is used once but never cached, and a file
  dropped by the snapshot byte budget is named in a `BUDGET_EXCEEDED` warning.
  A link between guidance files (such as `CLAUDE.md -> AGENTS.md`) is read,
  but a guidance path linked to any other file contributes no content.
