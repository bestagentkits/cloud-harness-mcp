# ADR 0007: Autonomous Pi Agents and Durable Missions

- **Status:** Proposed
- **Date:** 2026-11-29
- **Related Issues:** Issue #678 (epic). It extends the shared agent control
  plane from Issue #416 and session persistence from
  [ADR 0006](0006-agent-session-persistence.md). It does not relax
  [ADR 0001](0001-multi-tenant-isolation-and-haas-ladder.md) or the
  [security model](../security-model.md).

## Decision

1. Pi becomes a goal-first autonomous coding agent. It acts without per-action
   confirmation only inside an envelope that the runner resolves on the server:
   platform denials, then owner and project policy, then repository and branch
   scope, then execution lane, budget and model grants. A capability preset
   (`research`, `coding`, `ship`) can narrow that envelope but never widen it.
2. A **Mission** is a durable goal-and-coordination record on top of the #416
   control plane. It is not a second runtime, scheduler or event bus. A mission
   owns the goal, the Definition of Done, the admitted policy revision, the
   cumulative budget and deadline, session lineage, checkpoints and the result.
   Runs and attempts stay in the existing agent records, and `agentId` APIs
   stay compatible.
3. Upstream Pi owns the agent loop, model interaction, Code Mode, tool
   discovery, skills and context, and native sessions. CloudHarness owns
   authorization, isolation, workspace identity, budgets, effect
   reconciliation, canonical events and results, and mission coordination.
   Only audited built-in Pi extensions load; downloaded JavaScript extensions
   never run in the privileged runtime.
4. Every new capability ships behind an owner flag, off by default. The current
   `pi-coding` engine stays the default until the conformance suite and the
   benchmark show parity or better. The durable engine stays opt-in until
   park, release, reacquire and resume are proven across workspace expiry.
5. Results are trusted evidence, not model claims. The runner records the
   outcome as `VERIFIED`, `UNVERIFIED`, `PARTIAL`, `BLOCKED`, `FAILED` or
   `UNKNOWN_EFFECTS` and persists it before it emits settlement.
   `UNVERIFIED` means the run succeeded but nothing checked its Definition of
   Done. A successful run is never reported as `VERIFIED` on the model's word;
   only a runner-side verifier can produce that value.
6. Notifications reuse the existing event outbox and MCP Events webhook.
   Cursor reads and Dashboard SSE replay the same canonical event store.
   Observation quotas never terminate work that is otherwise valid; real
   execution and spend limits still do.

## Context

These facts were verified against `main` at `c8a5039` on 2026-11-29:

- `apps/agent-runtime/src/pi-session.ts` disables compaction, retry, images,
  extensions and skills and fixes `thinkingLevel: 'off'`.
- `apps/runner/src/agent-manager.ts` admits only `network-none` workspaces,
  sets `reasoning: false`, and derives `contextWindow` from the budget
  (`maxInputTokens + maxOutputTokens`), not from the model's real capability.
- `apps/model-gateway/src/budget.ts` reserves one input token per request-body
  byte. That is safe but pessimistic, and it is the root of Issue #540.
- `packages/contracts/src/events-api.ts` defines only four terminal events:
  `task.completed`, `task.failed`, `agent.settled` and `agent.failed`.
- Pinned versions are `pi-coding-agent`/`pi-ai` 0.84.2 and
  `pi-durable`/`pi-ai`/`chord` 1.3.0. The npm registry reports 1.7.0 as the
  latest for both engines on 2026-11-29.

## Considered options

- **Wholesale runtime rewrite or a third-party agent.** Rejected: it duplicates
  the #416 control plane and discards the effect ledger and session lineage.
- **A separate mission scheduler, Kafka or Redis.** Rejected: the SQLite state
  and outbox already give ordered, durable delivery for a single-owner harness.
  Revisit only if measurements show it is needed.
- **Mission as a thin record over the existing control plane (chosen).** It
  reuses the leases, the effect ledger, persistence and the outbox, and it adds
  only a state machine, checkpoints and correlated wakeups.

## Invariants (stop conditions)

Any phase that cannot keep all of these intact stops and is redesigned:

- Executors never receive control-plane credentials. Brokered credentials are
  scoped per call and never enter checkpoints.
- `network-none` is never silently relaxed. Dependency egress uses the existing
  attested `dependency-access` profile and fails closed.
- Spend limits are hard. A resume never resets the budget, and decision,
  retry, compaction and child-agent costs are charged to the mission.
- Unknown mutations are never retried blindly. Effects are reconciled before
  any resume.
- External events (webhooks, CI and review text) are data, never instructions
  or authorization.
- Merge, deploy and rollback require explicit pre-authorization plus passing
  branch protection and checks.

## Consequences

- Public contracts grow: `agent_run`, `agent_result`, `agent_events`, an
  extended `operation_wait` (no separate `agent_wait`), and later the
  `mission_*` tools. Their schemas, the
  `docs/mcp-api.md` guide, the cloudharness skill and the docs site must change
  together.
- New event types are added; old event names and payloads stay valid.
- The executable phase plan is in
  `plans/261129-0915-678-autonomous-pi-missions/plan.md`.
