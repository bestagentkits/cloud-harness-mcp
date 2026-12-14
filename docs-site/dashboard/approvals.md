---
title: Approvals
description: One inbox for everything waiting on you, held agent actions, privilege grants, package plans, activation and reconnect requests, with Approve & remember.
---

# Approvals

`/dashboard/approvals` is the inbox for every request that waits for your decision:

- **Agent actions**: a step of a [coding automation](/dashboard/automations), or a tool call
  of a running agent, that the [execution policy](/dashboard/agent-policies) holds for your
  approval.
- **Privilege grants**: requests to run a command in a workspace that needs your explicit
  approval before the runner will execute it.
- **Package plans**: requests to install or update a [managed toolbox package](/dashboard/packages).
- **Activation requests**: a model profile, automation rule or task recipe an AI tool saved
  disabled, waiting for you to turn it on.
- **Reconnect requests**: a GitHub or MCP server authorization that broke and needs you to
  connect it again.

Only you decide, on this page or in the [assistant's docked pane](/dashboard/assistant#approvals-in-the-docked-pane),
which shows the same pending requests with the same buttons and confirmations. No AI tool,
no agent and not the assistant itself can approve or deny anything; an AI tool can only wait
for your decision.

## Waiting on you

The **Waiting on you** section comes first. It lists every pending request from all
sources in one place, grouped by kind (**Agent actions**, **Privilege requests**,
**Package plans**, **Activation requests**, **Reconnect requests**), with the workspace,
when it was requested and expires, and the shortened digest. When the execution-risk
advisor assessed an agent action, its card also shows an advisory badge such as
*Risk: high · advisory*; it is information only, the policy gate decides, and a card
without an assessment shows no badge. The detailed sections for
each kind follow below it. It shows the 50 newest pending requests; decide some to see
older ones. The section tells *could not be loaded* (requests may still be waiting) apart
from *nothing is waiting*.

- **Approve** and **Deny** ask for confirmation, which repeats the digest the decision will
  name. A request that changed since you saw it is refused as changed (`APPROVAL_STALE`)
  and nothing runs.
- **Activation** and **Reconnect** requests have no decision buttons: **Open settings**
  takes you to the page where you turn the subject on or reconnect it, and the request
  then reads **Resolved**.
- **Details** on an agent action shows what it would do, for you only: the command with
  secret flags, credentials in URLs and token-like values replaced by `[REDACTED]`
  (at most 32 words), up to 50 paths, the payload hash the approval is bound to, and for
  an edit how many files and lines it writes and removes. File contents are never shown.
- Statuses are **Pending**, **Approved**, **Denied**, **Expired**, **Approved and used**,
  and **Resolved**.

### A running agent waiting for you

When a running agent's tool call needs your approval, the agent stops and waits: its agent
page reads **Waiting for approval** with a link here. While it waits it holds no container
and no model budget; the workspace stays open until the request expires. **Approve** starts
a continuation that retries exactly that call once (the agent page then reads **Continued**
and links the agent that carries on). **Deny** or letting it expire ends the agent as
failed. If the call changed in the meantime, the agent fails with `APPROVAL_STALE` and asks
again for the new call. Operators can turn the waiting off with
`AGENT_APPROVAL_PARK_ENABLED=false`; the agent then retries the call itself after you
decided.

### A review bundle of held edits

A file edit the policy holds for approval does not stop the agent. The edit is staged on the
runner, outside the workspace, and the agent carries on with the rest of its task without
seeing it on disk. When the agent finishes successfully, one **Review bundle** request
appears here, for example *Review bundle: 3 deferred edits (+42 -7)*. **Details** lists
every staged path, whether it is a new or a modified file, its added and removed lines, and
a short diff preview of the changed lines with a few lines of context. Credential-like text
in a preview is replaced by `[REDACTED]` before it is shortened, and a long preview ends
with a note that it was cut. No preview is shown for a credential file (such as `.env` or a
key file), for a file that contains a private key anywhere, even if the edit is elsewhere in it
(including a base64-encoded key, such as `tls.key` in a Kubernetes Secret, a PuTTY key, plain or base64-encoded, under any
file name, and a private JSON Web Key), for binary files, or once the bundle's preview space is used up; the card says why
instead. A raw key body stored without its `BEGIN` line or any encoding marker cannot be
recognised and is previewed like ordinary text, so keep keys in credential files. Previews are shown as plain
text and are not kept in browser storage. If you need to read more of a change before it
lands, deny the bundle and have the agent make the change where you can review it, for
example in a pull request.

Agents started with `ship` or `remediate` do not get a review bundle: they publish right
after the agent finishes, so their held edits ask and wait one at a time as described above.

- **Approve** applies exactly the staged bytes, once. Before writing, the runner checks
  that nothing staged changed since you saw it, that the policy still allows each edit
  under your approval, and that every file is still as the agent found it. If anything
  moved, nothing is written and the run fails with `APPROVAL_STALE`. If approvals are
  turned off before the edits are written, the run fails with `APPROVALS_DISABLED`.
- If the runner cannot ask you for the bundle, the run fails with `BUNDLE_REQUEST_FAILED`
  and nothing is written. If it cannot write the approved edits, the run fails with
  `BUNDLE_APPLY_FAILED`. `EFFECT_UNKNOWN` means the last write attempt may or may not
  have landed: check the listed paths in the workspace before asking again.
- **Deny** discards the staged edits and the run fails with `APPROVAL_DENIED`. Letting it
  expire does the same with `APPROVAL_EXPIRED`.
- A bundle never offers **Approve & remember**. Only you decide it, here: no MCP tool or
  agent can approve it.

Edits the policy denies outright (for example CI workflow files or secret files under a
capability preset), commands, and Git operations are never staged. Operators can turn
bundles off with `AGENT_APPROVAL_DEFER_ENABLED=false`; held edits then ask one at a time
as described above.

### Approve & remember

Some agent actions also offer **Approve & remember**: approve this request once and write
the narrowest [policy](/dashboard/agent-policies) rule that would have allowed it, so later
matching actions run without asking. It is offered only for a running agent's action, and only when the hold came from a
project mandatory approval, a project rule that requires approval, or a missing
task-recipe pin. A workflow step is always approved once (`REMEMBER_NOT_ALLOWED`).
A hard deny, a mandatory approval set globally, a platform rule or the risk advisor's
escalation can never be remembered.

The button first prepares a preview from the runner: the scope (the project or the task
recipe pin), each changed setting with its value before and after, and the **weakenings**
you confirm. **Approve and write rule** approves and writes the rule in one audited change:
either both happen or neither does. If the policy moved since the preview, or the list of
weakenings changed, nothing is written and the request stays pending; open the preview
again. The agent that asked keeps running under the new rule, and the request reads **Approved
and used**: the rule, not the approval, allows its retried call. Hard denies, mandatory
approvals set globally and budgets still apply.

## Agent actions

The **Agent actions** section comes first. It lists the coding runs that are paused as
**Waiting for approval** because the execution policy answered *require approval* for a
step the runner takes after the agent has finished: running the verify command, checking
the changed paths, committing, pushing the `agent/` branch, or opening the pull request.
The section explains itself when agent approvals are off: operators enable them with
`AGENT_APPROVALS_ENABLED=true` on the runner. While they are off, such a step fails the run
with `ACTION_DENIED:APPROVALS_DISABLED` instead of waiting.

Each held action shows:

- the step, a link to its run, and its status: **Pending**, **Approved, resuming**,
  **Denied**, **Approved and used**, or **Expired**;
- the action itself: its class, repository, branch, command or paths;
- why it waits: the policy's reasons and, when the execution-risk advisor was consulted,
  its answer (escalate or no change), risk, confidence and decision id;
- the change it would publish: files changed, lines added and removed, and the diff
  artifact kept for review;
- when it was requested and when it expires, and the **action digest**, shortened. Focus
  it, or hover it, to read the full value.

The run link opens the run's detail page, the same address the inbox notification uses.
Until the Automations page moves to the new dashboard, that address offers the classic
Dashboard for the run. Values the runner could not report read **Not reported**, and a path
list longer than 20 entries ends with how many more there are, so nothing is hidden silently.

The section tells three situations apart: approvals are **off** on the runner (the note
above), the list **could not be loaded** (an error with **Retry**; held runs may still be
waiting, so the badge shows **!**, or the count it could check followed by **+**, rather
than a plain number), and **nothing is waiting**. While approvals are off, a request the
runner still lists is shown without **Approve** or **Deny** and is not counted.

### Deciding an agent action

**Approve** and **Deny** appear only on a pending action that has not expired, and both
ask for confirmation. The confirmation repeats everything the digest covers (action class,
repository, branch, command, paths, package, host, platform effects and the agent's stated
reason, which the runner does not verify) and shows the full action digest the decision will name. Approving posts the digest shown on the row: the run resumes and
performs exactly that action once, on exactly the change shown in the diff artifact. A diff
larger than 1 MiB is shown cut short, and says so, with its file count and "line counts not
reported" instead of line counts; the approval still covers the whole change. If the change in the workspace differs
when the step runs, or a pre-commit hook adds to it, the run fails with `APPROVAL_STALE` and
nothing is published; at most a local commit is left in the workspace. The policy is checked again when
the step runs, so a deny you added in the meantime still wins, and an approval never lifts
a deny. If the run's workspace is closed or recreated while it waits, the run fails with
`APPROVAL_STALE` straight away instead of at the deadline. Denying
fails the run with `APPROVAL_DENIED`; the diff artifact stays. A decision is accepted
once: a second click, or a decision for an action that changed, expired, or belongs to
another identity, is refused and changes nothing. The page then says why (changed since
shown, already decided in another tab, expired, no longer listed, or not yours to decide) and reloads the list so you see what the
runner holds now. An advisor's answer is information only; it never decides for you. Both decisions are audited and, when notifications are on, reach
your [inbox](/dashboard/inbox).

An undecided action expires at the earliest of `AGENT_APPROVAL_TTL_MINUTES` (60 by
default), the policy's approval time limit, and the workspace lease, and the run fails with
`APPROVAL_EXPIRED`. An approved action the agent did not use before that deadline expires
too, and the agent asks again if it still needs it. A tool call of the coding run's own agent that needs approval is
listed under [Waiting on you](#waiting-on-you); the agent retries it once you decided.

## What a request shows

Each request lists its status, the requested command, the workspace it targets, the
working directory, the command's SHA-256 digest, and when it was created and when it
expires. The status is the one the runner reports: **Pending**, **Approved**,
**Rejected**, **Used** (approved and consumed by the command), or **Expired**. A pending
request whose expiry has passed reads as **Expired**.
The digest is what the runner verifies, so approving is approving *that* command rather
than a description of it.

## Decisions

**Approve** and **Reject** appear only on a pending request that has not expired.
**Approve** lets the command run in that workspace under your identity. **Reject**
discards the request and the command stays blocked. Both decisions are audited, and both
ask for confirmation first because neither can be undone. Decided, used, and expired
requests stay listed for a while without actions, so you can see what happened.

The rail shows a count next to **Approvals** only while an unexpired agent action, grant or
package plan is pending, so the absence of a badge means there is nothing to decide rather than nothing
to look at.

::: tip Where requests come from
A workspace that wants to run a privileged command raises a request instead of blocking
forever. Until you decide, the command does not run.
:::

## Package plans

The **Package plans** section lists the plans agents create with `packages_plan`. Each
plan is a preview of an install or update. The section is shown only when managed
packages are on. Otherwise it reads "Managed packages are off. Operators enable them with
PACKAGES_ENABLED=true."

Each plan shows:

- the package, the planned version, the ecosystem, and the scope;
- a comparison of the current release with the planned version, or **New install**;
- the **plan digest**, shortened. Focus it, or hover it, to read the full value;
- the requested version spec, the resolved source, the registry integrity, the dependency
  count, the estimated size, the binaries it exposes, the runtime versions, the number of
  affected workspaces, and when the plan was created and when it expires.

A risk list appears above the facts when the plan:

- runs npm lifecycle scripts;
- would expose a binary name another package already provides;
- was overtaken by a newer change to the same package.

### Deciding a plan

**Approve** and **Reject** appear only on a pending plan that has not expired. Approving
posts the digest shown on the row, and the confirmation repeats it in full. The runner
refuses the approval if the plan no longer matches that digest, if the plan expired, or if
the package changed since the plan was made. Ask the agent for a new plan in that case. An
approved plan that is not applied yet offers **Withdraw approval**. Both decisions are
audited.

The approval mode decides whether you see decisions at all:

- `PACKAGES_APPROVAL_MODE=required` (the default): every plan waits here.
- `PACKAGES_APPROVAL_MODE=none`: plans are approved by policy when they are created. They
  are listed for the record.

## In the new dashboard

In the [new dashboard](index.md#new-dashboard-preview), approving or rejecting reloads both
lists right away, so a decision made in another tab or by an expiry shows up on the next
action instead of leaving a stale count. The sidebar does not show a pending count yet, so
check this page for waiting requests.
