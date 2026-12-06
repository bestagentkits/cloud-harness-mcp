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
`apps/runner/src/agent-manager.ts`, and
`apps/runner/test/agent-approval-park.test.ts`.
