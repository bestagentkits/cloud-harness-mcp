# ADR 0013: Park an Agent on a Held Tool Call and Resume It After Owner Approval

- **Status:** Accepted
- **Date:** 2026-12-06
- **Related Issues:** Issue #777. It extends
  [ADR 0006](0006-policy-governed-coding-agents.md) and
  [ADR 0010](0010-agent-session-persistence.md). The gate, the executor
  restrictions and the runner-only authority in the
  [security model](../security-model.md) are unchanged.

## Context

Before this change, a preset agent's tool call that the policy gate decided as
`REQUIRE_APPROVAL` was refused, and nothing asked the owner. The agent kept its
container and model lease while it had nothing to do, or it gave up. Automation
workflows already waited for an owner decision (`WAITING_FOR_HUMAN`), but
interactive agents could not.

## Decision

1. **Asking.** When the broker refuses an agent tool call because the gate
   decided `REQUIRE_APPROVAL`, and no recipe or package plan is the owner's way
   to allow it, it opens one PENDING agent approval. The refusal carries the
   approval id and the `wait_for_approval` hint. While that approval is still
   pending, an identical call reuses it. A `DENY` never opens an approval, and
   an approval never lifts a `DENY`.
2. **Binding.** The approval is bound to the agent's session lineage root and
   to `sha256(gate input fingerprint ":" effect payload hash)`. The step key is
   the gate fingerprint, so an approval covers exactly one described action
   with one exact payload. The gate runs live again on every call. An approved
   match is consumed once (single use). An approved approval whose payload no
   longer matches is revoked, and the call is refused as `APPROVAL_STALE`.
3. **Parking.** A top-level preset agent parks once the held call settles. It
   parks only if its session is recorded, it has no live sub-agents, enough of
   its time budget remains for a continuation, and its interactive run is
   running. Parking moves the interactive run to `WAITING_FOR_HUMAN`, revokes
   the model lease, removes the container and seals the session. The workspace
   stays. The agent row ends `CANCELLED`, so the stored lifecycle never gains a
   waiting status. A separate park record (`agent_parks`) projects the public
   status: `WAITING_FOR_HUMAN` with `pendingApprovalId`, then `CONTINUED` with
   `continuedBy`, or `FAILED` with `APPROVAL_DENIED`, `APPROVAL_EXPIRED` or
   `APPROVAL_STALE`. The workspace is kept alive until the approval's deadline.
4. **Resuming.** An approve spawns one continuation of the parked agent. The
   spawn is idempotent by approval (`approval-resume:<approvalId>`), so a
   restart retries it safely. The continuation takes over the same interactive
   run and pinned policy instead of being admitted again. It gets the parked
   agent's remaining time, tokens and cost and a fixed prompt to retry the held
   call, which the broker lifts once.
5. **Ending.** A deny, an expiry, a recreated or closed workspace, or an owner
   cancel fails the park and its run. A cancel or a closed workspace also
   expires the approval if it is still pending. A periodic reconciler settles
   parks whose decision no listener saw.
6. **Kill switch.** `AGENT_APPROVAL_PARK_ENABLED=false` turns parking off. A
   held call is then only refused with the pending approval, and the same
   agent may retry the identical call after the owner decides. With agent
   approvals off (`AGENT_APPROVALS_ENABLED=false`), nothing is asked, as
   before.

7. **One feed, decided only on the Dashboard.** Agent approvals join
   privilege grants, package plans, owner-activation requests and broken
   authorizations in one principal-scoped approval feed read from each
   source at request time. Only the Dashboard's session-bound BFF decides an
   item; `operation_wait` (`approvalId` or `agentId`) and the
   `cloudharness.approval.requested`/`decided` events only observe. An
   `operation_wait` on a `missionId` is `NOT_SUPPORTED`.
8. **Approve & Remember.** An agent approval held by a project mandatory
   approval, a project rule or a missing task-recipe pin can also write the
   narrowest rule that would have allowed it. The runner recomputes the
   change from the stored approval, the owner confirms its weakenings, and the
   decision carries the preview's `expectedVersion` and `weakeningDigest`. The
   rule and the approve are written in one savepoint. A hard deny, a global
   mandatory approval, a platform rule and an advisor escalation are never
   rememberable. Only an agent approval is rememberable; a workflow approval
   is refused with `REMEMBER_NOT_ALLOWED` and is approved once instead.
9. **Remembering does not stop the requesting run.** A governed run pins its
   policy revisions and is stopped as `POLICY_STALE` by any change. The
   remember therefore moves that run's pin to the remembered revision by a
   compare-and-set, only when the run still pins exactly the heads the change
   was computed from, for that agent generation, workspace and project. A
   parked agent's continuation takes over the same run and inherits the pin.
   Every other policy edit still stops pinned runs. Under the new rule the
   retried call is allowed without the approval, so the remember marks the
   approval `CONSUMED` in the same savepoint and it can never lift a later
   call. Approval listeners (the park's continuation, the decided event) run
   only after the outermost transaction commits, so a rolled-back remember
   wakes nothing. Independently, an `APPROVED` agent approval lifts and is
   consumed only while `expires_at` is in the future; the sweeper moves one
   left unused past that deadline to `EXPIRED`, so the retried call files a
   new approval instead of meeting a dangling approved one.

## Consequences

- A waiting agent holds no container and no model lease. The cost is a
  continuation that replays the sealed session.
- `WAITING_FOR_HUMAN` and `CONTINUED` are additive public statuses, and older
  clients still see every status they knew. Filtering `agent_list` on them
  reads cancelled agents and filters by the projected status.
- Sub-agents, agents without a recorded session and agents with too little
  time left are not parked. They get the refusal and the approval, and they
  retry.

## Executable owners

`apps/runner/src/agent-governance/action-broker.ts`,
`apps/runner/src/agent-governance/approval-service.ts`,
`apps/runner/src/agent-governance/agent-park.ts`,
`apps/runner/src/agent-manager.ts`, `apps/runner/src/approval-feed/`,
`apps/api/src/dashboard-approvals-router.ts`,
`apps/runner/test/agent-approval-park.test.ts`, and
`apps/runner/test/approve-and-remember.test.ts`.
