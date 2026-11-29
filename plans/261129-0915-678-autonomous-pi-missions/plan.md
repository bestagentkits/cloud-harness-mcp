# Plan: Autonomous Pi agents and durable missions (Issue #678)

- **Status:** Phase 0 delivered. Phase 1: Pi coding SDK on 1.7.0; the Pi Durable upgrade is blocked (see below). Phase 2: the read-only `agent_result` slice delivered behind `AGENT_AUTONOMY_ENABLED` (off). Phase 3: #540 partly delivered (distinct lease-refusal codes with structured `dimension`, `requested` and `remaining` fields); provider-throttling codes and reserved-usage reporting remain. Other work not started.
- **ADR:** [ADR 0007](../../docs/adr/0007-autonomous-pi-agents-and-missions.md)

## Outcome, constraints and non-goals

- **Outcome:** a single MCP call submits a goal; Pi investigates, edits,
  builds, tests, ships within policy, and returns a verified result. A mission
  can park for days and resume safely.
- **Constraints:** the ADR invariants, a single-owner threat model, flags off
  by default, and preserved `agent_*` contracts.
- **Non-goals:** hostile multi-tenant execution, a new event bus or scheduler,
  and unrestricted production changes.

## Dependency inventory

| Package | Pinned | Latest (npm, 2026-11-29) | Owner |
| --- | --- | --- | --- |
| `@earendil-works/pi-coding-agent` | 1.7.0 (upgraded) | 1.7.0 | `apps/agent-runtime` |
| `@earendil-works/pi-ai` (coding) | 1.7.0 (upgraded) | 1.7.0 | `apps/agent-runtime` |
| `@earendil-works/pi-durable` | 1.3.0 | 1.7.0 | `apps/agent-runtime-durable` |
| `@earendil-works/pi-ai`, `chord` (durable) | 1.3.0 | verify | `apps/agent-runtime-durable` |

Before any version is pinned, the breaking-change review must cover: TypeBox
and pi-schema validation and coercion, the resource loader, tool reachability,
session entry and replay format, event hook names (`agent_end`,
`agent_settled`, `agent_before_settle`), model metadata, durable storage and
protocol, and licensing and security advisories.

## Related work to coordinate (do not duplicate)

#416 (control plane), #417 (full-cycle policy), #405 and #333 (action broker),
#396 (persistence and durable runtime), #393 and #394 (profiles and traces),
#540 and #544 (budget), #460 (PR DoD), #494 and #328 (events), #551, #555 and
#558 (Dashboard 2.0), and #602 (decision-plane canary). Re-audit each one's
real state in code before a phase depends on it.

## Phases

| # | Phase | Flag | Depends on | Exit criteria |
| --- | --- | --- | --- | --- |
| 0 | ADR, inventory, plan, benchmark design (planning only) | n/a | — | This document and ADR 0007 merged |
| 1 | Baseline benchmark and SDK modernization | none (redeploy to roll back) | 0 | Live baseline recorded before any behaviour change; `pi-coding` sessions written by 0.84.2 replay on 1.7.0; Durable lineages are not migrated in this phase (see the finding below) |
| 2 | Capability broker, Code Mode (read-only), `agent_run`/`agent_result` | `AGENT_AUTONOMY_ENABLED` | 1, #416, #405 | Milestone M1 scenario passes; forbidden actions are denied in tests |
| 3 | Compact tool projections, adaptive compaction and retry, #540 budget errors, canonical events and `agent_events` | `AGENT_EVENTS_V2` | 2 | Fewer input tokens measured against the baseline; zero observation-only terminations; cursor replay and gap tests pass |
| 4 | Mission domain, checkpoint and park/resume, correlated GitHub wakeups, Dashboard Mission Control | `AGENT_MISSIONS_ENABLED` | 3, #396 | Milestone M2 scenario and the recovery matrix pass; rollback is tested with running and parked work |
| 5 | Measured optimizations (warm pool, deeper remote execution) | per item | 4 | Only with a measured net benefit |

### Phase 1 — baseline and SDK modernization

- Golden tasks: exploration, review, bug fix, multi-file feature,
  shell/test/build, frontend screenshot, CI/review loop, interrupted
  continuation, delayed wake. Use the same model, repository, tasks and limits
  for each A/B arm, with repeated samples. Record p50/p95, success rate,
  model and tool calls, actual versus reserved usage, cost per success, and
  cold-start breakdown.
- Keep the SDK behind a small adapter in `apps/agent-runtime/src/` and
  `apps/agent-runtime-durable/src/`; upgrade the two engines independently.

### Phase 2 — autonomy slice

- Resolve presets on the server in the runner; reuse the workspace, GitHub,
  package, task and deployment brokers.
- Code Mode starts with read-only nested calls. Each inner call keeps
  authorization, idempotency receipts, cancellation and tracing. Writes are
  added only after replay conformance proof.
- `agent_result` projects outcome, changed files, commit/PR/CI refs, runner
  evidence (kept separate from agent claims), usage, cost, duration and next
  action. It stays readable after workspace teardown, under retention rules.
- Delivered first slice: a read-only `agent_result` behind
  `AGENT_AUTONOMY_ENABLED`, derived on read from the persisted terminal state
  and the agent's effect ledger (`agentVerdict` in
  `apps/runner/src/agent-manager.ts`). It reports `UNVERIFIED`, `PARTIAL`,
  `FAILED` or `UNKNOWN_EFFECTS` and a next action; `VERIFIED` and `BLOCKED`
  are in the schema but not produced. Changed files, commit/PR/CI refs and
  readability after teardown wait for the persisted result record below.
  Read-safe calls are counted apart from mutations and never change the
  outcome. A compacted agent reports no verdict (`outcome: null`). The client
  is told to raise the budget only when the agent's own budget ended the run.

### Phase 3 — efficiency and events

- Fix #540: expose remaining and reserved input, output and cost, with
  distinct error codes for provider throttling, cost limit and token limit.
- Use real model capabilities (context window, reasoning, output limit) in
  place of the budget-derived `contextWindow`.
- Versioned events with mission/run/attempt/agent IDs, a monotonic `seq`, and
  a source. Persist state and enqueue to the outbox in one transaction.

### Phase 4 — missions

State machine: `QUEUED → RUNNING → WAITING/PARKED → RUNNING →
VERIFIED/COMPLETED`, plus `PAUSED`, `BLOCKED`, `FAILED`, `PARTIAL`,
`CANCELLED` and `TIMED_OUT/EXHAUSTED`. Legal transitions are explicit, with
epoch fences and a single resume owner; a cancelled mission is never resumed.

Recovery test matrix: runner restart before and after dispatch and before the
receipt; an expired workspace; a wake after days; duplicate and out-of-order
events; a cancellation race; policy revocation; a missing checkpoint; a
conflicting branch head; a failed restore.

### Phase 1 finding: Pi Durable 1.7.0 is a stop condition

The coding SDK upgrade needed three changes: import TypeBox from `typebox`
because `pi-ai` no longer re-exports it, drop the removed
`enableInstallTelemetry` setting, and accept the disposition that `steer()`
and `followUp()` now return. The controlled resource loader still loads no
built-in extensions, and the existing tests prove that the session exposes
exactly the proxy allowlist.

Pi 1.x also keeps the system prompt as the first transcript message. The
runner persists only user, assistant and tool-result messages, so a
continuation replays the earlier conversation and Pi then records the system
prompt after it, just before the new prompt. No conversation content is lost,
and the benchmark now counts transcripts without system messages, the same way
it counts model requests. Prepending the system message to the replayed
history does not change this: Pi still records its own system message at
session start.

The real request converters hoist it. For both `openai-completions` and
`openai-responses`, the request carries exactly one system message, at index 0,
followed by the replayed history (including tool calls and tool results) and
then the new prompt. `apps/agent-runtime/test/gateway-request-order.test.ts`
pins this against a local HTTP gateway. No schema change is needed, and the
role CHECK stays at three conversation roles, so the chained session digest is
unchanged.

1.7.0 requests also carry `store: false` and, on the Responses API, a
per-session `prompt_cache_key`. Neither pulls stored server-side context, so
the gateway's stateful-field refusals are unaffected, and the gateway still
rewrites the output-token field for each upstream. Canary check: confirm that
each configured OpenAI-compatible upstream accepts these two fields.

The SDK upgrade is not behind a flag. Running two SDK versions side by side in
one image is not practical, so `AGENT_PI_SDK_V1` is dropped. The upgrade takes
effect for every agent on deploy, and rollback means redeploying the previous
release. Session logs are stored as Pi message objects in the three
conversation roles, whose shape is the same in 0.84.2 and 1.7.0. Both
directions were checked on 2026-11-29 against a fake OpenAI-compatible
gateway, on the openai-completions and openai-responses APIs. Each check
replays a log of a user turn, a tool call, its result and a reply, then
prompts again:

- `main`'s runtime on 0.84.2 replays a log written by 1.7.0. This is the
  rollback case.
- 1.7.0 replays a log written by 0.84.2.

In both directions the request carries the replayed turns in order, and the
new turn completes. These checks ran in a disposable worktree, because the
repository cannot install both SDK versions at once.

Release gates still owed before the unflagged deploy:
- the provider canary for `store` and `prompt_cache_key`;
- the live matched-cohort baseline against the previous release.

Neither is a CI result.

Pi Durable 1.3.0 to 1.7.0 is not a version bump. Durable 1.5.0 removed
`watchEvents`, `AgentEvent` and `AgentEventStream` in favour of conversation
watches, made `SessionEnd` tagged by `kind`, and replaced the `Storage.commit`
contract that `apps/runner/src/durable-session-store.ts` implements. Durable
1.6.0 also says that a database written by the new Harness "is not meant to be
opened by an older Harness". The rollback rule below therefore cannot hold.

**Decision (2026-11-29):** the engine stays on 1.3.0, which is still opt-in
and off by default, and the upgrade moves to the entry criteria of phase 4,
where park and resume first need it. Its own change must include:

- A one-way migration design that copies each lineage database before the
  first 1.7.0 open, so that rollback means restoring the copy.
- A conformance run of `remote-storage-conformance.test.ts` against the new
  `Storage` contract.
- A version marker, so that an older harness refuses a database written by
  1.7.0 instead of opening it.
- A check of whether any production Durable lineage exists. If none does,
  sealing 1.3.0 lineages as non-resumable replaces the migration.

Revisit sooner only if phase 2 or 3 needs a Durable 1.5+ API, or if a security
advisory affects 1.3.0.

## Migration and rollback

Turning a flag off is not enough while work is in flight: older code cannot be
assumed to understand or fence state that newer code wrote. Every rollback
follows this order:

1. Stop admissions and wakeups for the flagged feature.
2. Drain or cancel running agents, and reconcile every pending effect to
   `APPLIED`, `NOT_APPLIED` or `UNKNOWN`.
3. Checkpoint each non-terminal mission, including uncommitted edits and
   untracked files, then persist it as `PAUSED`. The only copy of an edit is
   never discarded.
4. Revoke model and workspace leases.
5. Back up the state database, and every Durable lineage database, before
   redeploying the previous image.

A paused mission resumes only on a release that understands its state, after
the policy, budget and workspace head have been revalidated.

Supported migration cohorts:

- A `pi-coding` session written by 0.84.2 replays on 1.7.0. Session
  persistence tests cover this.
- A session the adapter cannot replay is refused with a clear error, and its
  bytes are left untouched so that an older release can still read them.
- Pi Durable lineages are not migrated until the one-way migration design
  exists.

Ordering at a mission deadline: fence the mission and cancel its runs, then
reconcile effects, then persist the terminal or partial result together with
the final checkpoint. Terminal retention starts only after that. The last
checkpoint is never purged while the mission is still settling.

Tests must cover rollback with running and parked work, with pending effects,
and with a deadline race.

Canary each phase through the staged canary in `docs/deployment.md`. A merge
to `main` deploys to production and needs owner authorization.

## Scope traceability and milestones

Milestones are not the end of the epic. M1 is the first goal-first autonomous
run, M2 is the first durable multi-day mission, and the epic is complete only
when every row below is met.

| Epic requirement | Phase | Owning issue | Release gate |
| --- | --- | --- | --- |
| A. SDK modernization and baseline | 1 | #678 | Live baseline; replay cohorts above |
| B. Brokered shell, Git, build and test | 2 | #405, #417 | M1 scenario |
| B. GitHub PR, CI and review remediation | 2 | #417, #460 | M1 scenario |
| B. Policy-authorized merge, deploy and rollback | 2 | #417, #333 | Denied without pre-authorization; verified with it |
| B. Code Mode (read-only, then writes) | 2 | #678 | Per-inner-call authorization and replay conformance |
| B. Deferred tools and MCP Gateway, AgentKit skills | 2 | #678 | Permission-filtered catalog test |
| B. Bounded delegation | 2 | #416 | Shared budget and cascade cancellation tests |
| C. `agent_run`, defaults, sync/async/auto, `agent_result` | 2 | #678, #393 | Client tests with and without MCP Tasks |
| D. Compact projections, context editing, compaction | 3 | #678 | Matched-cohort token reduction |
| D. #540 budget refusals | 3 | #540 | Partly delivered: distinct lease codes with structured counts; provider-throttling code and reserved-usage reporting remain |
| D. Real model capabilities, thinking, virtual models (Jev/Clef) | 3 | #678, #602 | Decision models recommend, never authorize |
| D. Provider-aware caching, multimodal input | 3 | #678 | Cache economics reported; image spend bounds |
| E. Canonical events, SSE, `agent_events`, webhooks | 3 | #416, #494, #328 | Replay and gap tests; old event names still valid |
| F. Mission API, aggregate budget, park/resume, wakeups | 4 | #396, #416 | M2 scenario; recovery matrix |
| F. Dashboard Mission Control | 4 | #551, #555, #558 | Parity matrix row |
| Warm pool, deeper remote execution | 5 | #678 | Optional: deferred until measured |

Before a phase starts, check that each owning issue is ready: its code exists
and its acceptance criteria have been re-audited against `main`.

**M1 scenario:** one `agent_run` call on a real repository issue. The agent
investigates, edits, builds and tests, commits, pushes and opens a PR, fixes
CI and review feedback, and returns `agent_result` with runner-verified
evidence. Merge happens only when policy pre-authorizes it.

**M2 scenario:** a mission parks waiting for CI or review and releases its
runtime, model lease and workspace. It survives a runner restart and workspace
expiry, wakes on a verified GitHub event, restores uncommitted edits from its
checkpoint, resumes without repeating any effect, and delivers its result to a
reconnecting client.

## Benchmark targets (to validate against the baseline)

Benchmarks use two separate cohorts:

- **Matched cohort:** tasks that both versions can complete (exploration,
  review, read-only bug diagnosis). These give a valid A/B comparison.
- **New-capability cohort:** tasks the baseline proxy cannot do (shell, build,
  tests, screenshots, multi-day waits). These are scored only as end-to-end
  pass/fail gates, never as cost-per-success deltas.

Every run pins the profile revision, provider and API mode, model, thinking
level, repository SHA and task fixture, tool grants and cache state. Reports
include failures and N/A results in the success-rate denominator, and report
cold and warm runs, and actual and reserved usage, separately. No number has
been measured yet.

The targets below apply to the matched cohort only:

30–50% fewer input tokens, at least 30% lower cost per successful task, at
least 25% lower p50 wall-clock, p95 terminal notification under 3 s, and zero
observation-only terminations, unauthorized effects or duplicate mutations,
with no drop in verified completion rate. These are goals, not measured gains.

## Decisions (2026-11-29)

- **Benchmark arm:** both A/B arms use the owner's current default model
  profile. The baseline records the profile ID, the exact model ID and the
  budget limits, and later runs reuse that exact snapshot. The plan does not
  hard-code a provider, so the benchmark measures the harness rather than a
  provider switch. If that profile changes, the baseline is taken again.
- **Waiting:** extend the existing `operation_wait` to cover agent runs and
  missions; do not add `agent_wait`. This keeps a single bounded-wait contract
  and follows the epic's "reuse first" rule. A dedicated tool is reconsidered
  only if `operation_wait` cannot express agent terminal semantics without a
  breaking change.
- **Retention:**
  - A non-terminal mission keeps its checkpoints until its deadline
    (`maxDurationHours`); it never keeps them past that.
  - After a terminal state, the result and checkpoints follow the existing
    `AGENT_SESSION_RETENTION_MS` (7 days by default) and are then deleted.
    No new retention key is added.
  - Checkpoints never contain credentials.
- **`agent_result` storage:** the first slice derives the verdict on read
  instead of writing an `agent_results` row in the terminal transaction. The
  terminal status, `outcomeUnknown` and the effect ledger are already
  persisted before settlement is emitted, so a derived verdict is as durable
  as they are and needs no migration. A compacted agent loses its effect
  evidence and its uncertainty marker, so a compacted agent reports
  `outcome: null` instead of a verdict inferred from its status. The persisted result record arrives with the fields that
  are not derivable (changed files, commit/PR/CI refs, verifier evidence) and
  with readability after teardown.
- **Flag surface:** `agent_result` is listed in `tools/list` on every instance
  and refused with `NOT_SUPPORTED` while the flag is off, like the durable
  engine. The API cannot see runner flags, and hiding a tool per instance
  would make the public tool catalogue depend on deployment state.
