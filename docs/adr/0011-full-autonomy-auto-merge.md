# ADR 0011: Fail-Closed Auto-Merge for Full-Autonomy Agent Runs

- **Status:** Accepted
- **Date:** 2026-12-06
- **Related Issues:** Issue #775 (epic #772). It extends
  [ADR 0006](0006-policy-governed-coding-agents.md) and does not relax
  [ADR 0001](0001-multi-tenant-isolation-and-haas-ladder.md); the executor
  restrictions and the runner-only authority described in the
  [security model](../security-model.md) stay as they are.

## Decision

An interactive `agent_spawn` under the `full-autonomy` capability preset, with
the caller's explicit `ship` argument, may merge the pull request that the
runner opened for it. It merges only when every one of these holds, and stops
without merging otherwise:

1. The run's Project carries an explicit
   `autoMerge: {method, requireApprovingReview}` opt-in in its execution
   policy. Only a Project can opt in. The global policy has no such
   field, adding the opt-in is a weakening that needs the owner's confirmation
   and creates a normal revision, and the gate denies every `merge` action
   without it (`AUTO_MERGE_NOT_ENABLED`).
2. The policy gate allows the new `merge` action class for the run's pinned
   policy snapshot. The `full-autonomy` preset is the only preset that admits
   it, so a caller who narrows to `ship-pr` or below can never merge, and a
   prompt, repository file or webhook payload cannot select the preset, the
   Project or the revision.
3. The runner reads the base branch's protection through the GitHub API itself.
   The base must be protected (classic branch protection or a repository
   ruleset) and must require at least one status check.
4. Every required check is green on the exact head commit the runner verified
   and pushed. Green means a completed check run whose conclusion is `success`
   or a commit status whose state is `success`. A neutral, skipped, cancelled,
   failed or stale result refuses; a check that is still running waits. When
   the protection binds a required check to a GitHub App (classic `app_id`,
   ruleset `integration_id`), only check runs from that App count. Another
   App's check run or a commit status under that name refuses
   (`MERGE_CHECK_SOURCE_MISMATCH`). GitHub does not report which App posted a
   commit status, so a status cannot satisfy an App-bound check.
5. No review requests changes, either as the pull request's review decision or
   as any reviewer's latest review.
6. Unless the Project turned `requireApprovingReview` off (it defaults to on),
   someone other than the identity that opened and merges the pull request has
   approved its exact head commit, and that reviewer's latest verdict is still
   an approval. A bot's approval does not count. The run waits for the review up
   to its bound, then stops with `MERGE_REVIEW_REQUIRED`. Turning the setting
   off is a weakening that needs the owner's confirmation, like the opt-in.
7. The pull request is open, not a draft, still on the run's `agent/` branch and
   base branch, and its head is still the verified commit. It has no conflict
   and is not behind its base.
8. The merge call pins that commit (`matchHeadCommit`), so GitHub refuses it if
   the head moved between the read and the merge.

Anything the runner cannot read or does not recognise is an unknown state, and
an unknown state never merges (`MERGE_STATE_UNKNOWN`). A run that waits (a
required check still running, GitHub still computing mergeability) looks again
on a fixed interval and stops once its bound is reached. A refused merge ends
the run `FAILED` with its reason and leaves the pull request open for a human.
When the base branch merges through a merge queue, GitHub queues the pull
request instead of merging it: the run completes with the outcome code
`MERGE_QUEUED` and no merge commit, because the queue may still drop it.

The merge is the last runner-owned step of the run, after verify, commit,
create-only push and pull request. It has its own coding action receipt and
trace span like every other step. There is no approvals port for interactive
runs, so a merge that the policy holds for approval fails closed.

## Context

Issue #775 adds capability presets and lets an interactive agent run under one.
`ship-pr` lets the runner publish an agent's work as a pull request without ever
handing repository credentials to the executor. `full-autonomy` was defined as
`ship-pr` plus merging. Merging is the first agent action that changes a
protected, shared branch, and on most repositories merging to the default branch
triggers releases or deployments. It therefore needs a stricter and more
explicit boundary than opening a pull request.

## Threat model

The assets are the base branch's history and everything that consumes it:
releases, deployments, and other contributors' work. The relevant actors are:

- **The agent and everything it reads.** The agent runs repository-controlled
  code inside the executor and reads untrusted input (issues, files, web pages).
  Treat it as potentially hostile. By default it has no repository
  credentials. The one exception is an owner-created `GH_TOKEN` or
  `GITHUB_TOKEN` runtime secret, which the executor inherits; with it the agent
  can act on GitHub as the owner, including approving its own pull request when
  a GitHub App opened it. That token could already push and merge directly, so
  the review requirement does not hold against an agent that has it. The agent
  cannot call the runner's merge, and cannot change its own preset, Project or policy revision.
  The runner merges only the commit it verified and pushed, and the agent does
  not run the checks. It does write the code they run, though. The pushed commit
  is the agent's work, so it can change a test, a build script or anything
  else a required check executes so that the check passes. The protected paths
  stop it from editing CI definitions, but not the code and scripts those
  definitions call. Green checks therefore do not prove the change is safe.
  This is why the merge waits for an approving review from another identity by
  default. An owner who turns `requireApprovingReview` off accepts that the
  agent's own code decides the checks, and confirms that as a weakening. The
  review only means something when the agent cannot act as the reviewer, so do
  not give workspaces of an auto-merge Project a GitHub runtime secret. Without
  a GitHub App the pull request is opened with the owner's token, GitHub does
  not let the owner approve it, and such a run always ends with
  `MERGE_REVIEW_REQUIRED` unless another collaborator approves.
- **The MCP caller.** A caller can ask for `full-autonomy` and pass `ship`, but
  only at or below the bound preset. It cannot create the Project opt-in, which
  is a Dashboard/BFF owner action with a weakening confirmation.
- **Repository collaborators and CI.** Required checks and reviews come from
  GitHub. The runner trusts GitHub's answers about protection, checks and
  reviews, and trusts the owner's choice of which checks are required. A
  repository whose required checks prove nothing gives the merge no protection
  beyond what the owner configured; this is why an unprotected base, or one
  that requires no checks, refuses instead of trivially passing.
- **Spoofed checks.** Anyone with `statuses:write` or `checks:write` can report a
  green result under a required check's name. GitHub enforces a required
  check's source at merge time, but it does not enforce it for an actor that
  may bypass the protection. The runner therefore matches the source itself
  when the protection names one. A required check that may come from any source
  is only as strong as GitHub's own rule, so bind each required check to its
  App. The GitHub App the harness merges with must not be a bypass actor of the
  branch protection or rulesets. If it were, GitHub would skip every protection
  for its merge, and the runner's own reading would be the only gate left.
- **Races.** Someone may push to the agent branch, dismiss a review or re-run a
  check between the read and the merge. `matchHeadCommit` makes a moved head a
  GitHub refusal; a requested-changes review or a failed check that appears
  after the read but before the merge is the residual window, bounded by the
  time between the read and the merge call.
- **Lost answers.** A merge whose answer was lost is retried with the same
  idempotency key, and a pull request that is already merged at the verified
  commit is recognised as this run's merge instead of being merged twice. A call
  that GitHub accepted but whose result does not show a merge is recorded as
  `EFFECT_UNKNOWN` and never retried.

Out of scope: a compromised GitHub App or GitHub itself, an owner who
deliberately configures meaningless required checks, and merge queues'
own re-checks. A merge queue entry is recorded as `MERGE_QUEUED`, and the queue
decides the final merge.

## Alternatives considered

- **Global auto-merge switch.** Rejected: one switch would let every Project's
  full-autonomy runs merge. A per-Project opt-in keeps the blast radius to the
  repositories the owner named.
- **Trust the pull request's `mergeStateStatus` alone.** Rejected: GitHub
  reports `CLEAN` for an unprotected branch with no checks. The runner reads the
  protection and the checks itself and requires both.
- **Enable GitHub's native auto-merge.** Rejected for now: it would merge later
  without the runner re-deciding the gate, and after the owner withdrew the
  opt-in or narrowed the preset.
- **Let the agent call `pr_merge` as a brokered tool.** Rejected: the agent is
  the least trusted party, and the merge must not depend on anything it says.

## Consequences

- A new action class, `merge`, exists in execution policies. Older policies do
  not allow it, and the global policy cannot opt in, so nothing merges until the
  owner both binds `full-autonomy` and opts a Project in.
- The GitHub App needs contents and pull request write access to merge, and
  read access to the branch's protection and rules.
- `agent_status.governedRun` reports the `MERGE` phase, the merge commit, and
  `MERGE_QUEUED` for a queued pull request.
- With the default review requirement, a full-autonomy run merges only after a
  human approves. It saves the clicks of merging, not the review.
- The runner reads branch protection through a runner-internal helper action
  that is not exposed as an MCP tool.

The executable owners are `apps/runner/src/interactive-merge.ts` (readiness and
the merge step), `apps/runner/src/agent-governance/gate-evaluator.ts` (the
opt-in check), `packages/contracts/src/agent-policy-api.ts` (the policy
contract) and `worker/gh-helper.sh` (`branch_protection_get`). The refusals are
covered by `apps/runner/test/interactive-merge.test.ts` and
`apps/runner/test/capability-presets.test.ts`.
