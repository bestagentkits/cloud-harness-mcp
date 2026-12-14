# ADR 0013: Mission Fan-out, Shared Budget Pools and Runner-side Verification

- **Status:** Accepted
- **Date:** 2026-12-06
- **Related Issues:** Issue #779. It implements the mission coordination and
  the `VERIFIED` outcome that [ADR 0007](0007-autonomous-pi-agents-and-missions.md)
  reserved, on top of the #416 agent control plane. It does not relax
  [ADR 0001](0001-multi-tenant-isolation-and-haas-ladder.md),
  [ADR 0006](0006-policy-governed-coding-agents.md) or the
  [security model](../security-model.md).

## Decision

1. **A mission is keyed by its root agent.** `agent_spawn.mission` on a root
   agent opens one mission record. Every agent of that lineage joins it at
   spawn, and no new runtime, scheduler or event stream exists. Missions need
   `AGENT_AUTONOMY_ENABLED`, the same owner flag as `agent_result`. They do not
   need `AGENT_MISSIONS_ENABLED`, which owns the separate durable checkpoint
   feature.
2. **One shared budget pool, reserved and settled atomically.** Cost, input
   tokens and output tokens are reserved at each agent's full caps inside the
   spawn transaction, so the pool can never be overdrawn by a race. Each agent
   settles exactly once, charged at most what it reserved. Wall time is a
   mission deadline, and concurrency counts active children. The runner reaps
   expired missions first: it cancels members in post-order with
   `MISSION_DEADLINE` and closes the mission.
3. **Children only narrow.** A mission child can never hold a proxy operation,
   a budget or a capability preset beyond its parent's. A child that names no
   preset runs under its parent's, so its edits still pass the policy gate. A
   mission holds at most `AGENT_MISSION_LIMITS.maxReconciledMembers` agents,
   the number the verifier reconciles. `ship` and
   `continueFrom` are refused inside a mission, because publishing and session
   continuation would bypass the verifier and the pool.
4. **Per-child worktrees are a coordination boundary, not a security
   boundary.** `isolation: "worktree"` gives a child its own linked worktree and
   branch, and its proxied tools resolve inside it. Every agent of the
   workspace still runs in the same executor with the same authority, as
   [ADR 0001](0001-multi-tenant-isolation-and-haas-ladder.md) already accepts
   for a single owner. Worktrees exist so that parallel edits do not trample
   each other and can be merged deterministically, not to contain a hostile
   agent.
5. **Reconciliation is deterministic and never overwrites.** Before it commits
   anything, the verifier path-checks the checkout's pending changes and each
   succeeded worktree child's pending changes and branch commits, and stops
   with `PATH_CHECK_FAILED` on a refused path. It then commits the root
   checkout on its current branch and merges each succeeded child's branch in
   creation order (agent id breaks ties). A conflict is reported with its paths
   as `CONFLICT`. A worktree child that did not succeed is never merged. A
   child without its own worktree edits a tree that is reconciled, so if it
   did not succeed but applied any mutation (an `exec_run` included, since the
   ledger cannot tell which files a command changed), verification is
   `BLOCKED` with `FAILED_MEMBER_CHANGES` and commits nothing. Only `PASSED`
   keeps the runner's commits. Every other outcome resets the branch to the
   commit it held when verification started, keeping the working tree, so no
   runner commit survives a failed check.
6. **Only the runner reports `VERIFIED`.** `agent_verify` runs the owner-pinned
   Project Verified Recipes named by the Definition of Done, through the same
   approval check as `task_recipe`, plus changed-path checks. A credential-like
   path or worktree metadata always fails. CI configuration fails unless the
   Definition of Done allows it. `agent_result` maps a current `PASSED`
   verification to `VERIFIED`. Model output, tool results and logs never feed
   that decision, and `agent_verify` is not a proxy operation, so an agent
   cannot call it on itself.
7. **Remediation is bounded.** On a `FAILED` verification with `remediate:
   true`, budget and deadline left, the runner spawns one worktree child under
   the root. Its prompt is fixed text that quotes the bounded, redacted evidence
   as data, and it inherits the root's profile, operations and preset, capped by
   the pool. A mission gets at most `AGENT_MISSION_LIMITS.maxRemediationAttempts`
   remediations. A member that joins after a verification marks it stale, so a
   new verification is needed. The attempt is counted in the child's spawn
   transaction, and a priced profile needs cost left in the pool. The
   remediation worktree starts from the reconciled commit that failed.
8. **A deterministic stuck-loop guard.** The runner counts identical failing
   tool calls: the same operation, input digest, error code, exit code, and
   output head with timestamps, durations, hex ids and line numbers
   normalised. At the steer threshold it sends one steering message. At the
   stop threshold it ends the run `LIMIT_EXCEEDED` with `STUCK_LOOP`. No model
   judges the loop, so the same input always gives the same decision.

## Context

- Before this change, `agent_result` documented `VERIFIED` as reserved: a
  successful run was `UNVERIFIED` because nothing checked its Definition of
  Done.
- Parallel children in one checkout overwrite each other's files, and each
  agent's own budget does not bound what a fan-out spends in total.
- `task-recipes.ts` already pins owner-approved project commands by digest, so
  the verifier reuses that approval instead of accepting commands from the
  caller.

## Consequences

- Worktrees and verification need a single-repository workspace. Mission Git
  steps and recipes run in the agent sandbox, which has no network on
  `dependency-access` workspaces, the same as agent tool calls.
- Verification runs in the background, because recipes can outlast one
  request. `agent_verify` returns `RUNNING`, and a verification interrupted by
  a runner restart is recorded `BLOCKED` with `RUNNER_RESTART`.
- Reserving full caps is pessimistic: a pool admits fewer concurrent children
  than average spend would allow. A child's unused reservation returns to the
  pool when it settles.
- Mission worktrees are removed by the runner sweep once the mission is closed
  and all its members have settled, and only a clean worktree whose branch the
  checkout already contains. Any other worktree, such as a failed child's
  unmerged work, stays for inspection until the workspace closes. After the
  sweep removes one, the mission can no longer be verified again
  (`WORKTREE_UNAVAILABLE`).
- The stuck-loop guard applies to every agent, not only missions. Owners can
  turn either step off with `0` ([configuration](../configuration.md)).

## Executable owners

- Contract: `packages/contracts/src/agent-missions-api.ts`, `agent_spawn` and
  `agent_verify` in `packages/contracts/src/tool-schemas.ts`.
- Pool, membership and verification records: `apps/runner/src/agent-missions.ts`.
- Reconciliation, path checks and remediation prompt:
  `apps/runner/src/agent-mission-verifier.ts`.
- Stuck-loop guard: `apps/runner/src/agent-stuck-loop.ts`.
- Admission, deadline reaping, verdict and remediation:
  `apps/runner/src/agent-manager.ts`.
- Tests: `apps/runner/test/agent-missions*.test.ts`,
  `apps/runner/test/agent-mission-verifier.test.ts`,
  `apps/runner/test/agent-stuck-loop.test.ts`.
