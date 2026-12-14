---
title: Agents
description: The agent control center — hierarchy, budgets, logs, and control.
---

# Agents

`/dashboard/agents` is the agent control center. The workspace cockpit's **Agents**
tab renders the same view scoped to one workspace, so a filter and a fact mean the same
thing in both places.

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
- **Usage** — input and output tokens, cost, output bytes, tool time, wall time, and
  event count, each against its limit where a limit exists.
- **Logs** — a bounded, redacted tail. An oversized event is truncated with an explicit
  marker rather than silently dropped.
- **Messages** — steer a running agent or queue a follow-up. Each message carries a
  client-generated idempotency key, so a retry cannot double-deliver. **Cancel** cascades
  to every child agent and asks for confirmation first.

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
