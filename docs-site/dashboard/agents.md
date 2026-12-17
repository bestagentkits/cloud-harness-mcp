---
title: Agents
description: The agent control center — hierarchy, budgets, logs, and control.
---

# Agents

`/dashboard/agents` is the agent control center. The workspace cockpit's **Agents**
tab renders the same view scoped to one workspace, so a filter and a fact mean the same
thing in both places.

## Run a Pi agent

**Run Pi agent** (the Agents page header, or the button on a workspace's **Agents** tab)
starts one bounded Pi run without assembling an MCP payload. It calls the same
`agent_spawn` operation an MCP client uses, so the runner applies the same rules.

A run is **bounded, not a persistent session**: the agent works on one task within its
time, token and cost caps, then stops. While it runs you can steer it or queue a
follow-up from its page. Once it has ended, start a new run; the dialog does not resume
or reopen a finished agent.

The dialog asks for:

- **Workspace.** Agents run only in an active workspace opened with network **No
  network** (`network-none`). Workspaces with dependency access are listed but cannot be
  chosen; the dialog never changes a workspace's network. If none is eligible, open a new
  workspace with **No network** from [Workspaces](./workspaces.md). From a workspace's own
  tab, the run targets that workspace only.
- **Engine.** Shown only when the instance runs more than one agent engine: Pi,
  Pi Durable, Codex CLI or Claude Code, each behind its operator flag. Engines that
  are off are not listed. A managed CLI shows the version installed in the agent
  image and its supported range; one outside the range, or one that could not be
  checked, is listed but cannot be chosen. Codex CLI needs a profile on the Responses
  API and Claude Code one on the Anthropic Messages API (unless it runs on a
  subscription sign-in), and the dialog says so before anything is sent.
- **Runtime account.** For Codex CLI or Claude Code. **None** runs on the profile's API key through
  the Model Gateway. Otherwise choose one of your
  [runtime accounts](./runtime-accounts.md). Accounts that cannot be used are listed
  with the reason: not signed in, revoked or disabled, subscription runs off on this
  instance, runtime account admission off, or a stored key that is not the one the
  profile uses. A subscription sign-in talks to its provider directly, so the Model
  Gateway does not meter that run and the preview says the caps are not enforced by
  the gateway. The runner checks the account again at spawn and its refusal names the
  account reason.
- **Model profile.** Only **ACTIVE** profiles can be chosen. Disabled profiles and
  profiles still syncing are listed with their state. A profile that was never checked
  against its provider, or whose last check was for an earlier revision or failed, shows a
  warning. The run is pinned to the profile's current revision: if the profile is edited
  or disabled after you choose it, the spawn is refused instead of running a different
  revision. Manage profiles in [Models & Budgets](./models.md).
- **Task.** The instruction Pi starts with. The Dashboard sends it to the runner and does
  not store it in the browser.
- **What the agent may do.** **Read-only** (list, read and search files), **Edit**
  (read-only plus write, patch and create directories), or **Custom**. A preset is
  narrowed to the operations the profile allows, and the dialog names any it left out.
  Shell commands and Git operations are not offered: the runner grants them only to
  coding-workflow agents.
- **Caps.** Time limit, cost cap, and input and output tokens. They start at the
  `agent_spawn` defaults, lowered to the profile's limits, and cannot exceed them.

**Review** shows the workspace, the model and revision, every granted operation, and
the cost. The cost cap is the hard ceiling: the gateway stops the run when it is spent.
The preview also prices the token caps at the revision's list prices: every input token
at the highest of the input, cache-read and cache-write prices across the prompt-size
tiers a request of this run can reach, with an unknown cache price never below what the
runner charges. That figure is "at most" only at list prices; if the revision has no
list price, it is not shown. Usage is an estimate from the profile's prices, not
provider billing, and the gateway charges a provider-reported cost instead when it is
higher. **Spawn agent** then starts the run and opens its page. A refused spawn shows
the runner's reason in the dialog (for example a workspace with network access, or caps
above a spend policy). If the profile changed since you chose it, the dialog reloads the
profiles and returns to the form so you can review the current revision; if an earlier
attempt timed out, check the Agents list first, because that attempt may have started.

Retrying from the open dialog reuses the request's idempotency key, so a lost answer
never starts a second agent. Closing the dialog drops the key: after a lost answer, check
the Agents list before starting again. A retry after the profile's revision changed is
refused rather than replayed.

## The list and the hierarchy

Agents are shown twice on purpose: as a nested list built from `parentAgentId` (so a
screen reader gets real nesting and a child appears under the agent that spawned it) and
as a flat table that names each parent. An agent whose parent is not on the page is
attached to the root instead of disappearing.

Each row carries the agent's status, workspace, model profile, age, TTL, token use,
cost, and cost-budget utilisation. A limit the runner never reported reads as **Not
reported** rather than `0%`, and an over-spend clamps at 100%.

The per-agent token use and cost are the agent's own estimate, reported by the agent
runtime from the profile's prices. They are not provider billing, and they are not what
aggregate spend policies count: the runner's spend ledger counts each run's whole cost
cap while it runs, then the model gateway's own accounting once it ends. A spawn that
would take a spend policy over its limit is refused with `LIMIT_EXCEEDED` and never
appears in this list.

## One agent

Opening an agent shows four sections, plus a fifth for a mission agent:

- **Overview** — status, profile, parent, start and terminal times, expiry, terminal
  reason, whether the outcome is unknown, and the proxy operations the agent may use.
- **Run record** (Codex CLI and Claude Code runs only) — what the run ran on, recorded
  when it started: the engine, the CLI version, the adapter revision, the credential
  mode (API key through the Model Gateway, or a subscription sign-in) and the runtime
  account by its label. An account deleted since shows its opaque id. The record holds
  no path, key or login.
- **Usage** — input and output tokens, cost, output bytes, tool time, wall time, and
  event count, each against its limit where a limit exists.
- **Logs** — a bounded, redacted tail. An oversized event is truncated with an explicit
  marker rather than silently dropped.
- **Messages** — steer a running agent or queue a follow-up. Each message carries a
  client-generated idempotency key, so a retry cannot double-deliver. **Cancel** cascades
  to every child agent and asks for confirmation first.
- **Command receipts** — every message and cancel sent from the page, with when it was
  sent and last checked. A message shows one receipt state; a cancel shows one per
  affected agent that had a live run. `RESERVED`, `SENT` and `ACKNOWLEDGED` are not
  final, so the page checks again every few seconds by replaying the same request and
  key, which never sends the command twice. `APPLIED`, `REJECTED` and `UNKNOWN` are
  final. Codex and Claude Code agents reject every message. A state the Dashboard does
  not know yet is shown as not final and still followed. After three failed checks the
  follow stops and **Check again** resumes it. Receipts live only in the open page.

An agent that belongs to a mission also shows a **Mission** section:
- the shared budget pool (committed cost and tokens against the pool caps, members, active children and the deadline) and the Definition of Done recipes;
- the agent's own worktree and branch, and the stuck-loop guard's count when it has seen repeated failing calls.
- when the operator enabled the `supervision` Decision Plane purpose and a stalled run was judged, a **Supervision advice** row labelled *Advisory only*: the suggested action (continue, steer the agent, or cancel the run), its confidence, and the tool-call count it was judged at. The runner never acts on it; use **Messages** or **Cancel** yourself if you agree. This row and the stuck-loop count also appear for an agent outside a mission.

On the mission root, the section shows the runner's verdict and the latest verification evidence: reconciled branches, conflicts, refused paths, and each recipe's exit code with a bounded output tail. When the runner asks for it (next action `VERIFY` or `REMEDIATE`), **Verify mission** runs the runner-side verifier; tick the option to spawn a remediation agent if verification fails and budget remains. Only a passing runner-side verification makes a mission `VERIFIED`; the button cannot. See [`agent_verify`](/reference/tools#agent-verify).

When agent traces are enabled, a **Traces** panel lists the agent's recent runs and
draws the newest run's span waterfall; see [Traces](./traces.md).

## Filters

Status, workspace, parent agent, profile, and attention state. Filters are reflected in
the URL, so a filtered view can be shared or reloaded.

In the new dashboard, an agent's log does not follow new output until you turn on
**Follow**. While Follow is on and the agent is still running, the page reads new log
lines and the agent's status every few seconds; it stops when the agent finishes or you
leave the page.
