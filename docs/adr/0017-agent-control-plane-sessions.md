# ADR 0017: Agent Control Plane and Canonical Sessions

- **Status:** Proposed. The identity slice ships first; the RunCoordinator
  extraction is pending (see "Rollout").
- **Date:** 2026-12-17
- **Related Issues:** Issue #879 owns this decision as a slice of epic #416,
  which owns the runtime-neutral lifecycle contract. ADR 0010 owns session
  persistence, ADR 0013 approval park and resume, ADR 0015 the managed CLI
  runtimes and their adapters (#397), and ADR 0016 runtime accounts and
  admission (#717). #682 owns mission checkpoints and handoff, #726 run and
  attempt recovery, and #681 the Dashboard Agents Control Center. This ADR
  names the shared control-plane modules and the identity model those
  decisions plug into; it does not restate them.

## Context

The runner drives four agent engines (Pi Coding, Pi Durable, Codex, Claude
Code) through one adapter port (`apps/runner/src/agent-runtime-adapter.ts`,
version 3). Its public identity was the `agentId` alone, plus the
`runId`, `attemptId` and `lineageRootId` that `agent_events` added in #745.
Three gaps remained:

1. **No conversation identity.** A caller could not tell which agents belong to
   one conversation without walking `continuedFrom` links, and that walk breaks
   once a closed workspace is compacted into tombstones.
2. **Overloaded continuity words.** `session.persisted`, `session.continuable`
   and `run.resumable` existed as optional, engine-dependent fields, and nothing
   stated that no engine restores an interrupted attempt. A client could read
   "persisted" as "resumable" or "resumable" as "recoverable".
3. **No ownership map.** Responsibilities the epic separates (registry,
   credential broker, execution backend, run coordinator, command broker,
   event store) partly existed as modules, but run coordination still lives in
   `apps/runner/src/agent-manager.ts`.

## Decision

### 1. Module ownership

| Responsibility | Owner today | Owns | Never owns |
| --- | --- | --- | --- |
| Runtime registry | `agent-runtime-registry.ts` | Which engines exist, their capabilities and port version, refusing an adapter of another version | Auth, budgets, run state |
| Runtime adapters | `agent-runtime-adapter.ts` (Pi), `managed-cli-runtime-adapter.ts` (CLIs) | Start record, native event normalization, command delivery, native session store, seal result | The runner database, credentials other than the run's own, policy |
| Credential broker | `credential-broker.ts` (#397) | Resolving a run's account credential at start | Run lifecycle |
| Execution backend | `agent-launcher.ts` (container and network), `agent-gateway-control.ts` (model lease) | Starting, stopping and leasing one attempt | Deciding whether an attempt starts |
| Run coordinator | `agent-manager.ts` (to be extracted) | Admission, spawn, lifecycle transitions, generation fencing, restart reconciliation, sealing, the effect ledger checks before a proxied call, approval parking through `agent-governance/agent-park.ts`, status projection | Engine protocols, credential material |
| Command broker | `agent-governance/command-broker.ts` | Routing and gating every engine's proxied operations (`AgentCommandBroker`) and the message and cancel receipt state machine (`AgentLifecycleCommands`) | Run admission |
| Event and trace store | `agent-event-store.ts`, `agent-trace-store.ts` | Redacted events, cursors, traces (#394) | A second event bus or scheduler |
| State | `agent-state-repository.ts`, `principal-store.ts` | Persisted records, tombstones, schema migrations | Business decisions |

```mermaid
flowchart LR
  MCP[MCP tools] --> API[API]
  Dash[Dashboard BFF] --> API
  API -->|internal runner API| RC[Run coordinator]
  RC --> REG[Runtime registry]
  RC --> CB[Credential broker]
  RC --> EB[Execution backend]
  RC --> ST[(State repository)]
  REG --> AD[Runtime adapters]
  EB --> AC[Agent container]
  AD <-->|agent channel| AC
  AC -->|proxied tool calls| CMD[Command broker]
  CMD --> ST
  AC -->|output records| EV[Event and trace store]
  EV --> ST
```

The API never reaches the runner's state or the engines directly; adapters
never read the runner database or receive a credential other than the run's
own (ADR 0015, ADR 0016 section 1a).

### 2. Identity model

| Entity | ID | Scope and lifetime |
| --- | --- | --- |
| Session | `sessionId` (`ses_` + 24 hex) | One conversation: a `continueFrom` chain. Derived from the owning principal and the chain's root agent. |
| Agent | `agentId` | One agent record: the public addressing key of every tool, Dashboard URL and idempotency record. Unchanged. |
| Run | `runId` | The root agent of the `continueFrom` chain, so a run lies inside one session. `agent_events` already sets it so. Checkpoints still record the spend lineage root, which differs only for a delegated child, until they are aligned (#879). |
| Spend lineage | `lineageRootId` (`lineageSpend.lineageRootId`, `AgentExecutionIdentity.lineageRootId`) | A budget lineage, not a run: the root agent, its continuations and its delegated children, for cumulative cost attribution and `AGENT_MAX_COST_MICROS_PER_LINEAGE`. No tool addresses a run or session by it. |
| Attempt | `attemptId` (`att_` + 24 hex) | One `(agentId, generation)` execution. A restart or reconciliation never reuses a generation. |
| Trace | `traceId` (`trc_…`) | The #394 trace of one attempt's model and tool calls. |
| Native session | `AgentNativeSessionRef` | The engine's own session reference. Runner-internal and opaque; never projected to callers and never equated with `sessionId`. |

`sessionId` is additive. It is computed by
`apps/runner/src/agent-session-identity.ts` as a SHA-256 of a version tag, the
owner ID and the root agent of the continuation chain, once at spawn, and
stored on the agent row (`agents.session_id`). It is stored rather than derived
on read because closing a workspace deletes the session rows that name a
continuation's root while the agent rows stay. A delegated child
(`parentAgentId`) and an agent spawned without persistence start their own
session, because they start their own conversation. Including the owner keeps
the ID principal scoped: the same root under another principal yields another
ID, and every lookup still filters by owner.

`runId` follows #416's nesting: session, then run, then attempt (owner decision
on #879). Because a delegated child is its own session by design, a run cannot
span a delegation tree. Budget attribution across that tree is a separate,
legitimate need, which the spend lineage (`lineageRootId`) covers. Before this
ADR, checkpoints wrote the spend lineage root into `runId`. Aligning them with
the continuation root changes stored checkpoint manifests (#682), so it is a
tracked follow-up on #879 rather than part of this slice.
### 3. Continuity claims

Each live agent status carries `continuity` with four claims that are never
advertised for one another:

| Claim | Meaning | Source |
| --- | --- | --- |
| `sessionPersisted` | The conversation log is stored by the runner or the engine's runner-side store. | Session row exists and is not purged. |
| `sessionContinuable` | A new agent may continue this one through `agent_spawn.continueFrom`. The spawn can still be refused: only one successor is allowed, and a byte budget or profile check can also refuse it. | Sealed, within bounds, engine continuable, lineage not sealed by an engine upgrade. |
| `runResumable` | That continuation would also resume unfinished work. | Engine capability `resumesUnfinishedWork` and the seal result. |
| `attemptRecoverable` | The interrupted attempt itself could be restored in place. | Always `false`: a restart ends the attempt `INTERRUPTED` and never replays (ADR 0010, #726). |

The existing `session` and `run` fields keep their shape; `continuity` restates
them as always-present booleans so a client never infers a claim from an
absent field.

### 4. Mapping, migration, tombstones, generation and retention

- **Existing records.** State schema v21 adds a nullable `agents.session_id`
  and backfills it in the migration transaction:
  - an agent whose session row still names its root gets that root's session;
  - an agent with no session row in an active workspace was spawned without
    persistence, so it is its own root;
  - an agent in any other workspace may have lost its session row when the
    workspace closed, so it gets `null` rather than a guessed ID that would be
    wrong for a continuation.

  The backfill fills only agents with no stored ID, so a downgrade followed by
  a re-upgrade keeps every ID already stored.
- **Tombstones.** v21 also adds a nullable `agent_tombstones.session_id`, which
  compaction copies from the agent row. A tombstone written before v21 has
  `null`.
- **Generation.** `sessionId` does not change with the agent generation or the
  workspace generation; generation fencing stays on `(agentId, generation)` and
  `attemptId`.
- **Retention.** A session lives as long as any of its agents or tombstones.
  Tombstones keep it until their lookup horizon
  (`AGENT_LOOKUP_HORIZON_SECONDS` after `AGENT_RETENTION_SECONDS`, both in
  `docs/configuration.md`); after that the ID resolves to nothing, like the
  agent ID it was derived from. Because derivation includes the root agent ID,
  which is never reissued, a purged session ID is never reissued either.
- **URLs.** Dashboard routes and MCP tools stay keyed on `agentId`; no route or
  tool accepts a `sessionId` in this slice.

### 5. Compatibility and rollback

- The public change is additive: optional `sessionId` and `continuity` on the
  live status and `agent_list`, optional nullable `sessionId` on the compacted
  status. No input schema changes, so the tools list hash is unchanged.
- Schema v21 downgrades to v20 through `downgradeStateSchemaToV20`. It only
  resets the version and keeps both nullable `session_id` columns, which a v20
  runner never names, because the IDs of a closed workspace's continuations and
  of compacted agents cannot be derived again. The downgrade loses nothing. The
  runbook entry is in `docs/operations.md`.
- The Dashboard BFF does not project the new fields yet; the deferral is
  tracked in `docs/dashboard-parity-matrix.md`.

### 6. Comparison with the #397 `CodingRuntimeAdapter`

The #416 brief sketched `probe/capabilities`, `create-or-reference-session`,
`startRun`, `observe`, `command` and `dispose`. The shipped port maps onto it
as follows:

| #397 sketch | Shipped port (v3) | Difference |
| --- | --- | --- |
| `probe` / `capabilities` | `AgentRuntimeAdapter.probe`, `AgentRuntimeCapabilities` | Same. Capabilities are static per engine and instance. |
| `create-or-reference-session` | `AgentRunDescriptor` (lineage root, `sessionLog`, `resume`) and `AgentNativeSessionRef` | The runner, not the adapter, decides continuation and owns `sessionId`; the adapter only receives the history or the native store reference. |
| `startRun` | `AgentRuntimeSession.startRecord` + `startRun` | Split so the runner completes and audits the start record before delivery. |
| `observe` | `AgentRuntimeSession.observe` | Same; normalizes into runner records, never directly into the event store. |
| `command` | `AgentRuntimeSession.command` | Steer, follow-up and cancel only; receipts are the command broker's, not the adapter's. |
| `dispose` | `AgentRuntimeSession.seal` | Seal also reports `resumable` and `overCap`, which feed the continuity claims. |

Storage requests (`handleStorage`) have no counterpart in the sketch: they keep
Pi Durable's store in the runner instead of the container.

### 7. Pi baseline

The Pi Coding path stays the default and is guarded by the existing suites:
`apps/runner/test/agent-manager.test.ts`,
`apps/runner/test/agent-runtime-adapter-conformance.test.ts` (all four engines
plus the synthetic adapter) and the session persistence tests. A RunCoordinator
extraction must leave them unedited.

## Rollout

1. This slice: the ADR, `sessionId`, `continuity`, schema v21 and its
   downgrade.
2. Next: extract the run coordinator out of `agent-manager.ts` as pure moves
   with the Pi baseline suites unedited, once the parallel receipt work on the
   same file has merged, so the extraction does not conflict with it.

## Consequences

- Clients can group agents by conversation and read continuity without
  inferring it from absent fields.
- A run lies inside one session, and the spend lineage is a separate budget
  ID. Checkpoints must move `runId` to the continuation root before any tool is
  addressed by run.
- Agents compacted before v21, and agents of a workspace that was no longer active at the v21 migration and had no session row left, report `sessionId: null` permanently.
