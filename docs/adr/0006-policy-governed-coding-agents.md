# ADR 0006: Policy-Governed Coding Agents

- **Status:** Accepted
- **Date:** 2026-10-19
- **Related Issues:** Issue #417 (this decision). It keeps the single-owner
  trust model of [ADR 0001](0001-multi-tenant-isolation-and-haas-ladder.md)
  and the advisory-only rule of [ADR 0004](0004-decision-plane.md).

## Context

Automations already start agent runs from webhooks, but they are hard-limited
to read-only proxy operations. Letting an agent edit, test, publish a branch or
open a pull request needs an answer to one question before every action: is
this action allowed for this owner, on this project, right now? Without a
single answer, each runtime and each caller would grow its own rules, and a
Dashboard preview could say one thing while execution does another.

The answer must also survive hostile input. A webhook body, a repository file
or a prompt can say anything. None of it may choose the principal, the project
or the policy, and none of it may talk the harness out of a hard deny or a
mandatory approval.

## Decision

### One owner-authored policy, two scopes

The owner writes a versioned `ExecutionPolicy`: one global document and,
optionally, one per project. The schemas live in
[`packages/contracts/src/agent-policy-api.ts`](../../packages/contracts/src/agent-policy-api.ts).
The global document lists allowed action classes, hard denies, mandatory
approvals, default effects, repository/branch/path/command/package/host scope,
budgets and approval expiry. A project document can only narrow it: remove
classes, add denies or mandatory approvals, shorten lists, lower budgets. A
project may choose the effect of a class only where the owner marked that
class `delegable`.

Narrowing is enforced twice. A save that widens the global policy is refused
with the offending fields (`POLICY_WIDENS`), and the merge ignores any widening
field at evaluation time and reports it as ignored.

Revisions are immutable rows in the runner SQLite. The head moves by
compare-and-swap on the expected version, rollback writes a new revision, and
every write, removal and rollback is audited. A stale version is a conflict
before any policy check. A change that weakens the effective policy needs a
confirmation bound to a digest of the weakening list the owner reviewed (shown
in full), the operation, the global revision, the target head version and the
policy's highest version, so a confirmation cannot be replayed after the policy
moved or was deleted, or for another operation. Simulations are read-only and not audited.
While no global policy is stored, a read-only default applies that allows only
`read`.

### Cloud Harness owns identity

The principal comes from the authenticated owner session or service identity,
and the project is a Cloud Harness project id checked against the metadata
store. Request bodies, webhook payloads and agent output are never a source for
either. The Dashboard routes take scope and project from the path after reading
the body, and the runner channel validates the full request before it runs. A
project policy whose project no longer exists stays readable and removable, but
every action bound to it is denied (`PROJECT_POLICY_ORPHANED`).

### A single pure gate

`evaluateGate` in
[`apps/runner/src/agent-governance/gate-evaluator.ts`](../../apps/runner/src/agent-governance/gate-evaluator.ts)
is a pure function of an action descriptor, a frozen policy snapshot and
runtime facts. It returns `ALLOW`, `REQUIRE_APPROVAL` or `DENY` with a reason
code, matched rules, the policy revisions it read and a fingerprint of the
action. The source comment there owns the precedence order: platform
invariants, then runtime facts, then the global hard deny, scope, allowed
classes, project narrowing, mandatory approval, and finally the effective rule.
The first terminal result wins. The descriptor's free-text `reason` is never
read.

`PURE_GATE_EVALUATOR`, a frozen instance of the `GateEvaluator` port, wraps
that function. The Dashboard simulation and the execution entry point
(`AgentPolicyService.decide`, which the coding broker calls) both use it,
with the same resolver and the same advisor-availability setting, so a preview
cannot drift from the decision execution starts from. The only difference is
the advisor's answer, which exists only at execution time: a simulation shows
a discretionary action as pending.

### Advisors can only escalate

`advisor_or_approval` is the one discretionary effect. With an advisor
configured the gate returns `REQUIRE_APPROVAL` with `ADVISOR_REQUIRED`, so a
caller that reads only the decision never lets a pending action run. A
`DecisionAdvisor` answers `no_change` or `escalate`, nothing else. Only a valid
`no_change` turns the pending decision into `ALLOW`; a missing, late or
malformed answer counts as `escalate`. `combineAdvisor` never lowers any other
decision, and `decide` combines evaluation and the answer in one call. With no
advisor configured the effect resolves to `REQUIRE_APPROVAL`. An advisor, a
project or prompt text can never override a hard deny or a mandatory approval.

The advisor is a policy setting, not only a runtime capability. The global
policy's `advisor` block enables it and holds the risk threshold, the minimum
confidence and the fallback mode (`require_approval` by default, or `deny`).
A project can only turn it off or make it stricter. When the policy enables the
advisor but it cannot answer (purpose off, no key, timeout, rate limit, invalid
answer, low confidence, redaction failure) the fallback mode applies and the
decision records the reason. A confident `escalate` is always
`REQUIRE_APPROVAL`; only the owner's own fallback mode can turn an advisor
outcome into `DENY`. An action that touches a CI/workflow file or a dependency
manifest or lockfile is never put to the model: measured against the real Jev
model, those changes were rated low risk, yet a CI change runs later with the
repository's secrets and a dependency change is a supply-chain change. The
advisor escalates them locally with no egress (`sensitive_paths`), and the
fallback mode applies as for any unanswered action, so `deny` still wins over
approval. The decision records the advisor's decision id, risk and
confidence, and carries the policy's confidence floor so `combineAdvisor`
enforces it whatever advisor answered. The advisor receives the evaluator's
subject (the class whose rule produced the pending decision, and whether the
command runs `git push`), not only the declared class. This release
implements the advisor and the `decide` call that consults it; the coding
broker is its first caller.

### The orchestrator owns publishing

An agent edits inside its workspace. Publishing a branch and opening a pull
request are separate action classes (`publish_branch`, `open_pr`) that the
harness performs through its action broker after the gate, scoped to the
policy's branch prefixes. The agent never holds the credential that publishes.

### Ports

[`apps/runner/src/agent-governance/ports.ts`](../../apps/runner/src/agent-governance/ports.ts)
versions the boundaries later work builds on: `RuntimeAdapter`,
`ExecutionBackend`, `ActionBroker`, `PolicyResolver`, `GateEvaluator`,
`DecisionAdvisor`, `EventStore` and `NotificationAdapter`. This release
implements `PolicyResolver` (`StorePolicyResolver`), `GateEvaluator`
(`PURE_GATE_EVALUATOR`) and `DecisionAdvisor` (`ExecutionRiskAdvisor`, the
Decision Plane `execution-risk` purpose); the others are interfaces for later
work. Each implementation
declares the contract version it serves as a literal type, so an adapter
written against another version fails to compile. A breaking change adds a new
version instead of editing the current one.

### Off by default

`AGENT_POLICIES_ENABLED` defaults to off. While it is off the channel answers
`FEATURE_DISABLED` and the Dashboard shows how to turn it on instead of an
editor. No MCP tool is added.

## Rejected alternatives

- **Per-runtime policy.** Each runtime would encode its own rules, and the
  Dashboard could not preview them truthfully.
- **Project policies that can widen.** A project is a convenience for the same
  owner, not a separate authority. Allowing widening would make the global hard
  deny advisory.
- **Advisor-authorized actions.** A model answer is evidence, not consent. It
  may raise a decision to approval but never grant one.

## Consequences

- Every governed action has one auditable decision with the revisions it used.
- The owner can test a draft against real actions before saving it.
- The policy store, the evaluator and the simulation shipped first; the coding
  broker added enforcement later and reuses this resolver and evaluator
  unchanged (see the implementation notes below).
- Command analysis for platform invariants is static and has two outcomes. A
  container runtime or privilege tool in program position denies, because a
  platform deny cannot be approved. The gate analyses argv only and never parses
  shell syntax: shell strings are never analysed; they always require approval.
  Earlier attempts to read a subset of bash kept missing cases bash runs
  differently, so a script string is unanalyzable whatever it contains. The
  gate is a policy layer, not a sandbox: unknown programs that the owner's
  command scope admits are not modelled for argument-borne execution, and
  containment comes from the executor restrictions in
  `apps/runner/src/workspace-service.ts`. A
  command the analysis cannot read exactly needs a mandatory owner approval
  (`PLATFORM_COMMAND_UNANALYZABLE`) that no advisor or project rule lowers, so ordinary commands such as
  `grep -r docker .` stay usable. The analysis does not read files a command
  runs, so the executor's isolation stays the boundary for that indirect
  execution.
- Turning the flag off makes the two policy tables inert. No existing table
  changes.

## Implementation notes: the coding broker

The coding broker that the consequences above anticipated ships behind
`AGENT_CODING_ENABLED` (off by default; it needs `AGENT_POLICIES_ENABLED` and
`AUTOMATIONS_ENABLED`). These notes record what it settled; the trust
boundary is described in the
[security model](../security/events-and-automations.md#coding-automations).

- **Opt-in per rule.** An automation rule's optional `coding` block (project,
  verify command, base branch) selects coding mode. Without it a rule keeps the
  read-only workflow unchanged. The broker is always attached to the engine, so
  the kill switch and the receipts work the same whichever mode a rule uses.
- **One execution call site.** Every agent and runner action reaches the gate
  through `CodingActionBroker.executionDecision` in
  [`action-broker.ts`](../../apps/runner/src/agent-governance/action-broker.ts),
  which calls `AgentPolicyService.decide` on the evaluated descriptor. The
  advisor is consulted only for a pending discretionary action and can never
  lower a decision; without an available advisor the evaluator decides that
  action alone and it fails closed. The decision is stored with the action, so its receipt names the
  Decision Plane id when the advisor was consulted. Simulation keeps calling
  `evaluate`, which never contacts the advisor.
- **Ports.** `ActionBroker` (`CodingActionBroker`) and `ExecutionBackend`
  (`WorkspaceExecutionBackend`) are now implemented. `RuntimeAdapter` is now
  the engine adapter port (`AgentRuntimeAdapter` in
  [`agent-runtime-adapter.ts`](../../apps/runner/src/agent-runtime-adapter.ts)),
  one port shared by the Pi engines and the managed CLIs; starting and
  cancelling a run go through its session. Every adapter declares the actions
  it brokers in a manifest
  ([`runtime-adapters.ts`](../../apps/runner/src/agent-governance/runtime-adapters.ts)),
  and spawn admission checks each spawn against it after the probe, so a
  runtime that cannot broker an operation, or that acts natively where the
  gate cannot decide, is never granted it.
- **One command broker.** At tool time every engine's proxied operations pass
  `AgentCommandBroker`
  ([`command-broker.ts`](../../apps/runner/src/agent-governance/command-broker.ts)):
  it routes each operation by an exhaustive table (the workspace service's
  fenced proxy, or the manager's runner hook for mission operations),
  refuses an unknown one, and hands every call to
  `CodingActionBroker.executeAgentTool` when the coding broker is attached, or
  refuses the brokered-only operations when it is not. The workspace service
  no longer carries its own copy of that refusal and routing.
- **Lifecycle receipts.** `agent_message` and `agent_cancel` go out through the
  broker's lifecycle half, so their receipts move through one state machine
  whatever the engine (`RESERVED -> SENT -> ACKNOWLEDGED -> APPLIED`,
  `REJECTED` or `UNKNOWN`). `SENT` never means the engine applied a steer: only
  the engine's own `command_receipt` moves a receipt past it, and an open receipt
  becomes `UNKNOWN` at the run's end or a restart, never resent. Receipt reasons
  are bounded and the run's lease is redacted from them, as for effect receipts.
- **Package manifests are installs.** A write to a lockfile or package manifest
  is classified `package_install`, not `edit`, so a policy that allows edits
  does not silently allow dependency changes. The lockfile install runs once,
  before the agent starts, with one receipt per locked package.
- **Receipts over foreign keys.** `coding_actions` rows reference workflows by
  id without a foreign key, so they outlive the workspace and are purged with
  their workflow.

Rollback: set `AGENT_CODING_ENABLED=false` and restart the runner. Running
coding workflows fail with `CODING_DISABLED` before publishing anything more;
published branches and pull requests stay for the owner. The tables are
additive, so an older runner ignores them and re-enabling needs no migration
([configuration](../configuration.md#coding-automations)).

## Implementation notes: owner approvals

`AGENT_APPROVALS_ENABLED` (off by default) lets `REQUIRE_APPROVAL` wait for the
owner instead of failing. These notes record what that settled; the trust
boundary is in the [security model](../security/events-and-automations.md#coding-automations).

- **Only runner steps wait.** Verify, the path checks, commit, push and opening
  the pull request run after the agent has ended, so pausing them holds no live
  model session and costs no tokens. A held agent tool call still fails with
  `ACTION_REQUIRES_APPROVAL`: pausing it would keep a Pi session and its lease
  open for an unbounded time, which the run budget cannot account for.
- **One approval per pause, bound to a digest.** The approval stores the
  descriptor, its sha256, the gate decision (with the advisor's decision id),
  the policy revisions and the run's pause counter in the existing runner state
  database (`agent_action_approvals`); there is no second store. A decision
  names the digest it was shown, and a guarded state change makes it
  single-use. The approval also binds the change it showed: the SHA-256 of
  Git's raw listing of it, whose full object ids name every changed file's
  whole content, so a diff too large to show in full is still bound
  completely. The resumed run recomputes it before the approved step is
  dispatched, and an approved commit again right before it commits and on the
  commit it made, and fails as `APPROVAL_STALE` when it differs. What an
  approved run commits and publishes is therefore exactly the change the
  approval is bound to, never content added after the owner reviewed it. A
  diff over 1 MiB is shown cut short, so for such a change the owner reviews
  the rest in the workspace; the binding still covers all of it.
- **Approval never overrides the gate.** On resume the step is decided again;
  the approval lifts only `REQUIRE_APPROVAL`, only for the held step itself and
  the same digest, and only while approvals are enabled. It is consumed when
  that step is admitted, whether or not the re-gate still needed it. The push
  repeats the commit's path checks and cannot wait, so an approved commit path
  check also covers the push's check of the same paths with the same digest. A `DENY`
  (for example a hard deny added while waiting) still wins, and an advisor
  answer can escalate but never approve.
- **Fenced resume.** The resumed step runs under
  `automation:<workflow>:resume:<approval>`, so its receipt is new and a
  restart replays it at most once; the held step keeps its `REJECTED` receipt.
- **Waiting is not running.** The wait is subtracted from the run-time budget,
  the workspace lease is renewed for it, and the deadline is the smallest of
  the configured TTL, the policy's approval TTL and the lease. The run keeps
  its concurrency slot and workspace while it waits.

Rollback: set `AGENT_APPROVALS_ENABLED=false`. The sweeper fails waiting runs
with `APPROVALS_DISABLED` and expires their approvals; later held steps fail as
`ACTION_DENIED:APPROVALS_DISABLED`. The schema change (the `WAITING_FOR_HUMAN`
state and the approval columns) is additive, so re-enabling needs no migration.

A preset agent's held tool call, parked while it waits and resumed after an
approve, and the unified approval feed with Approve & Remember are recorded in
[ADR 0013](0013-agent-approval-park-and-resume.md).
