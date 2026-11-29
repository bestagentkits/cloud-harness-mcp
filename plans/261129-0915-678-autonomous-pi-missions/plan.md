# Plan: Autonomous Pi agents and durable missions (Issue #678)

- **Status:** Phase 0 delivered. Phase 1: Pi coding SDK on 1.7.0; the Pi Durable upgrade is blocked (see below). Phase 3: #540 budget refusal codes delivered. Other work not started.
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
| 0 | ADR, inventory, plan, benchmark harness design | n/a | — | This document and ADR 0007 merged |
| 1 | Baseline benchmark and SDK modernization | `AGENT_PI_SDK_V1` | 0 | Golden-task baseline recorded; adapter conformance tests pass on both old and new pins; old sessions still replay |
| 2 | Capability broker, Code Mode (read-only), `agent_run`/`agent_result` | `AGENT_AUTONOMY_ENABLED` | 1, #416, #405 | Goal-first run completes a bug fix end to end with trusted evidence; forbidden actions are denied in tests |
| 3 | Compact tool projections, adaptive compaction and retry, #540 budget errors, canonical events and `agent_events` | `AGENT_EVENTS_V2` | 2 | Fewer input tokens measured against the baseline; zero observation-only terminations; cursor replay and gap tests pass |
| 4 | Mission domain, checkpoint and park/resume, correlated GitHub wakeups, Dashboard Mission Control | `AGENT_MISSIONS_ENABLED` | 3, #396 | The recovery test matrix below passes; no duplicate mutations or lost edits |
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

Pi Durable 1.3.0 to 1.7.0 is not a version bump. Durable 1.5.0 removed
`watchEvents`, `AgentEvent` and `AgentEventStream` in favour of conversation
watches, made `SessionEnd` tagged by `kind`, and replaced the `Storage.commit`
contract that `apps/runner/src/durable-session-store.ts` implements. Durable
1.6.0 also says that a database written by the new Harness "is not meant to be
opened by an older Harness". The rollback rule below therefore cannot hold.

The engine stays on 1.3.0, which is still opt-in and off by default. Before
the upgrade can start, two things are needed:

- A one-way migration design that copies each lineage database before the
  first 1.7.0 open, so that rollback means restoring the copy.
- A conformance run of `remote-storage-conformance.test.ts` against the new
  `Storage` contract.

## Migration and rollback

- Every phase is additive and flag-gated. Rolling back means turning off the
  flag and redeploying the previous image; new tables are additive and ignored
  by older code.
- The SDK upgrade keeps the old pins buildable for one release. Sessions
  written by the old engine either replay through the adapter or are refused
  with a clear error, never silently corrupted.
- Back up the state database before every schema migration. Missions that are
  parked when their flag is turned off move to `PAUSED`, not to deletion.
- Canary each phase through the staged canary in `docs/deployment.md`. A merge
  to `main` deploys to production and needs owner authorization.

## Benchmark targets (to validate against the baseline)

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
