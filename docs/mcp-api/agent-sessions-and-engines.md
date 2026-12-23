# Agent sessions, engines and receipts

Part of the [MCP usage and tool semantics](../mcp-api.md).

## Canonical session and continuity claims

Every live `agent_status` and `agent_list` entry carries a `sessionId`
(`ses_` plus 24 hex characters) and a `continuity` object
([ADR 0017](../adr/0017-agent-control-plane-sessions.md)). Both are additive:
`agentId` remains the key every tool, Dashboard URL and idempotency record
uses, and no tool accepts a `sessionId` yet.

- `sessionId` names the conversation. Every agent of one `continueFrom` chain
  reports the same value; an agent spawned without persistence, and a
  delegated child (`parentAgentId`), starts its own session. It is scoped to
  the owning principal, fixed at spawn, and kept when the workspace closes.
  It is `null` only for an agent with no stored session. That is an agent that,
  when state schema v21 first arrived, sat in a workspace that was no longer
  active and had no session row left, so its root was unknown even if it was
  its own. It is also an agent a v20 runner spawned after a rollback whose root
  the re-upgrade could not find.
- `continuity` states four separate claims, never one for another:
  `sessionPersisted` (the conversation log is stored), `sessionContinuable`
  (a new agent may continue it through `continueFrom`, which can still be
  refused, for example by a byte budget), `runResumable` (that
  continuation would also resume unfinished work) and `attemptRecoverable`
  (the interrupted attempt itself could be restored in place). No engine
  restores an attempt in place, so `attemptRecoverable` is always `false`; a
  restart still ends the attempt `INTERRUPTED`. The first three equal
  `session.persisted`, `session.continuable` and `run.resumable` and are
  `false` where those fields are absent.

## Persisted sessions and `continueFrom`

When the operator enables agent session persistence (off by default; see
[configuration](../configuration.md#managed-agents)), the runner records each
completed user, assistant, and tool-result message of a new agent's Pi session
in its state store. A run is still never resumed in place: `continueFrom`
starts a *new* agent, with its own ID, container, model lease, and budget,
whose session is first loaded with the earlier agent's verified history and
then given the new `prompt`.

- A continuation runs on the earlier agent's model profile, because its history
  was produced by that model and replaying it into another provider or model
  is not supported. `profileId` may be omitted on a `continueFrom` spawn and
  then inherits that profile; a `profileId` that resolves to a different
  profile is refused with `INVALID_INPUT`. Any other spawn that omits
  `profileId` runs on the owner's
  [default model profile](agent-traces-models-and-accounts.md#default-model-profile).
- `agent_status` and `agent_list` add `session` (`persisted`, `continuable`,
  `messages`, `bytes`), `run.resumable` (`false` except for the durable engine below), and
  `continuedFrom` for an agent spawned with persistence. Agents spawned with
  persistence off report none of these fields.
- A session becomes continuable when its agent reaches any terminal status,
  including `CANCELLED` and `INTERRUPTED`. It is not continuable when its log
  is incomplete, exceeded the configured message or byte bounds, or would
  have pushed the stored sessions of its workspace, owner, or instance past
  their aggregate byte budget; the run itself is not affected. A tool call the
  earlier run never answered is closed before the new prompt with the outcome
  the runner settled for it (see
  [Agent tool receipts and replay](#agent-tool-receipts-and-replay)), or with a
  generic interruption error when it has none.
- `continueFrom` is refused before any agent exists with `NOT_SUPPORTED` when
  persistence is off; `NOT_FOUND` for an agent outside this owner and
  workspace; `STALE_GENERATION` for an earlier workspace generation;
  `CONFLICT` (retryable) while the earlier agent is still running; `CONFLICT`
  when it has no persisted session, its log is not continuable, its model
  profile is no longer enabled, or another agent already continued it (each
  session has at most one successor; continue that one instead);
  `LIMIT_EXCEEDED` when the replayed log and the new prompt together cannot
  fit one agent start record (the earlier agent stays continuable with a
  shorter prompt) or when copying the log would exceed the workspace, owner,
  or instance session byte budget (the message names which; it is not
  retryable as is, since stored sessions are freed only when retention purges
  them or their workspace closes, so start a fresh agent instead); and
  `EXPIRED` once retention purged the log. Normal spawn
  admission and budget checks also apply. When the log leaves little room,
  repository guidance is shortened to fit.
- Repository guidance is composed into the new prompt as for any spawn. Pass
  `repositoryContext: "none"` to avoid repeating guidance the history already
  holds.
- Closing or expiring the workspace deletes its persisted sessions; sealed
  sessions are otherwise purged after the configured retention.

## Durable engine (`runtime`)

When the operator enables the durable engine (off by default; see
[configuration](../configuration.md#managed-agents)), `agent_spawn` accepts
`runtime: "pi-durable"`. The default, `"pi-coding"`, is what every spawn without
`runtime` runs, and its start, status, and results are unchanged. A durable
agent keeps its session in a runner-side store shared by its whole
`continueFrom` lineage, independent of session persistence:

- `runtime` is refused with `NOT_SUPPORTED` while the engine is off, also for a
  `continueFrom` of a durable agent. A continuation runs on its predecessor's
  engine: omit `runtime` to inherit it; a different `runtime` is
  `INVALID_INPUT`.
- `agent_status` and `agent_list` add `runtime: "pi-durable"` for a durable
  agent, alongside the session fields above. `run.resumable` is `true` only
  when the ended run left unfinished work in the store, for example a run cut
  off by a runner crash; it is never `true` for a cancelled run, and a runner
  that stops gracefully cancels its agents.
- A durable run whose store is still over `AGENT_DURABLE_MAX_LINEAGE_BYTES`
  when the run ends (it normally ends `LIMIT_EXCEEDED`) reports
  `session.continuable: false` and `run.resumable: false`, and a
  `continueFrom` of it is `CONFLICT`, since no continuation could commit to
  it. The runner decides this at the end of the run, against the closed store
  and the cap configured then; a mid-run measurement that passed the cap only
  because of the write-ahead log does not count. A run ended by an aggregate
  session byte budget stays continuable; its continuation succeeds once the
  budget frees up.
- A durable agent whose session an earlier durable engine release wrote
  (Pi Durable 1.3.0) is sealed: it reports `session.continuable: false` and
  `run.resumable: false`, and a `continueFrom` of it is `NOT_SUPPORTED`; start
  a new agent instead. Its store is kept until its workspace closes or
  retention purges it, so a runner rollback can still continue it
  ([operations](../operations.md#durable-engine-upgrade-pi-durable-130-to-17-and-rollback)).
- Streamed progress (answer text and running tool output) is stored in
  batches, at most about 1 s after it was streamed, while tool calls, their
  results, and anything else that changes the session are stored before they
  take effect. After a runner or agent crash, `agent_logs` and the agent's
  events can therefore show up to about 1 s of streamed text or tool output
  that the stored session lacks, and a continuation may answer differently
  from what was already streamed.
- A continuation resumes that unfinished work before the new `prompt`. A tool
  call the run left in flight is asked of the runner again under its original
  request ID, so the effect ledger below settles it: the model gets the stored
  or reconciled result, `EFFECT_NOT_APPLIED`, or `EFFECT_UNKNOWN`, a call that
  never reached the executor runs now, and the runner never issues a
  dispatched mutation again. A continuation of a
  cancelled agent cancels the unfinished work instead and runs only the new
  prompt. Nothing resumes without an explicit `continueFrom`.
- Each run gets its own model lease and budget; work resumed from the
  predecessor counts against the continuation's caps. A run whose store
  outgrows the configured size cap, or whose writes would pass or have passed
  the workspace, owner, or instance session byte budget (the store's size on
  disk counts toward them), ends as `LIMIT_EXCEEDED`; a durable continuation
  is refused with `LIMIT_EXCEEDED` while usage is already over one of those
  budgets.
- Closing or expiring the workspace deletes the lineage's store; it is also
  deleted once retention purged every session of its lineage.

## Managed CLI engines (`runtime: "codex"`, `"claude-code"`)

`agent_spawn` also accepts `runtime: "codex"` and `runtime: "claude-code"`,
the official Codex CLI and Claude Code run as engines
([ADR 0015](../adr/0015-managed-coding-cli-runtimes.md)). Each is off until the
operator enables it ([configuration](../configuration.md#managed-agents)) and
builds the agent image with the pinned CLIs. The engines run one bounded,
noninteractive CLI turn per agent:

- The spawn is refused with `NOT_SUPPORTED` while the engine is off, while the
  agent image lacks the CLI, while the installed CLI version is outside the
  supported range of `apps/runner/managed-cli-runtimes.json`, and while the
  model profile uses an API the CLI cannot drive through the Model Gateway.
  Codex needs a profile on the Responses API and Claude Code one on the
  Anthropic Messages API (`apiMode: "messages"`, offered for the Anthropic and
  Custom providers). The Pi engines speak only the OpenAI APIs and refuse a
  Messages profile the same way. Nothing is created when a spawn is refused.
- Every engine, the Pi engines included, then passes the same conformance
  check: its declared action manifest must broker each granted
  `proxyOperations` entry and perform no native action the policy gate cannot
  decide. A spawn that fails it is refused with `NOT_SUPPORTED` and a message
  starting `RUNTIME_UNSUPPORTED:`. Every shipped engine brokers every proxy
  operation, so this refuses nothing today; it guards engines added later.
  The check runs before any native-login egress proxy, gateway sync or probe,
  so a refused spawn starts nothing. A probe that fails transiently (for
  example the container engine is briefly unreachable) refuses the spawn with
  a retryable `UNAVAILABLE` instead.
- The CLI reaches the model only through the Model Gateway under the agent's
  own lease, budget and profile (API-key mode); no provider key enters the
  agent container. It reaches the workspace only through the agent's
  `proxyOperations`, which are decided, executed and bounded as for Pi. The
  agent container has no workspace mount, and the CLI's own shell, file,
  browser and web tools are turned off by its flags. Its machine-readable
  events are translated inside the agent container into the same event,
  usage and terminal records as Pi, so `agent_status`, `agent_logs`,
  `agent_events` and `agent_wait` are unchanged; unknown CLI events are
  dropped, never forwarded.
- `agent_status` and `agent_list` add `runtime` for such an agent. It is
  never continuable: `continueFrom` of it is `NOT_SUPPORTED`, and
  `agent_message` steering and follow-ups are not delivered (the agent emits
  one notice saying so). `agent_cancel`, the deadline and the output limits end
  the CLI's whole process tree. A run interrupted by a runner restart ends
  `INTERRUPTED` and is never replayed.
- `accountConnectionId` (optional, no default) runs the agent on one of the
  caller's own native subscription logins instead of API-key mode. It is the
  owner opt-in exception in the
  [security model](../security/agent-engines-and-accounts.md#native-subscription-login-the-second-owner-opt-in-credential-exception).
  The checks run in this order, and a refusal creates nothing (no row, lease,
  network or container):
  - `FEATURE_DISABLED` unless the instance enabled native login for that
    runtime ([configuration](../configuration.md#managed-agents)).
  - `INVALID_INPUT` for a runtime that drives no managed CLI.
  - `NOT_FOUND` for another principal's connection.
  - `FORBIDDEN` for a revoked or disabled connection.
  - `AUTHORIZATION_REQUIRED` for a connection that is not signed in.
  - `DEPENDENCY_EGRESS_UNAVAILABLE` when the provider egress profile cannot be
    attested.

  The connection is checked again at launch, so a revocation in between fails
  the agent before it starts. Such an agent reaches only its provider's hosts
  and never the Model Gateway, so the gateway does not enforce its token and
  cost caps. It cannot spawn mission members. Omitting the field keeps API-key mode exactly
  as before. Each managed CLI run also records its CLI version, adapter
  revision, credential mode and opaque connection id runner-side.
  `agent_status` and `agent_list` report it as `runRecord` (`runtime`,
  `cliVersion`, `adapterRevision`, `credentialMode`, `accountConnectionId`):
  the account is the native login, or the account admission admitted for an
  API-key run, and `null` for a plain API-key run. It holds no path, key or
  login, and is absent for an agent without a record, such as a Pi agent.

  When the owner enabled runtime account admission, the field changes as
  described in [Runtime accounts and admission](agent-traces-models-and-accounts.md#runtime-accounts-and-admission):
  it may also name an API-key account, and the native-login checks above run
  after the engine and model profile are admitted, inside the ordered account
  checks.

## Agent tool receipts and replay

An agent's proxied workspace tool calls are not MCP tools, but the runner keeps
an effect ledger for them so that a call delivered twice never acts twice. The
agent runtime names each proxy request after the model's tool call ID, and the
runner keys the ledger by that request ID, the operation, and the agent's
lineage (an agent and every `continueFrom` successor of it), so a continuation
repeating an earlier call finds the earlier outcome. Each operation's replay
class is `AGENT_PROXY_REPLAY_CLASS` in
[`packages/contracts/src/runner-api.ts`](../../packages/contracts/src/runner-api.ts);
the ledger and its fences are in
[`apps/runner/src/agent-manager.ts`](../../apps/runner/src/agent-manager.ts) and
[`apps/runner/src/agent-effect-reconciler.ts`](../../apps/runner/src/agent-effect-reconciler.ts).

- A tool call's request ID is derived from its tool call ID and the number of
  earlier tool call blocks in the session transcript that carry the same ID,
  whether or not Pi executed them, so a provider that repeats or omits IDs
  still gets one request ID per call, and a replay of the transcript derives
  the same IDs.
- A first call's result is the executor's result. The runner records the call
  before it reaches the executor and records its outcome, with the result's
  hash, before sending the result. When the executor request itself fails, for
  example because a cancel or a graceful runner stop aborted it, a read gets
  the failure, but a mutation gets `EFFECT_UNKNOWN` and is recorded as unknown,
  because it may have landed before the failure. A durable run cancelled at
  that point can end before its engine stores that answer, so its transcript
  shows the call as aborted instead. An agent spawned with session persistence or on the
  durable engine also stores the exact result text (its receipt) until its lineage holds
  `AGENT_MAX_RECEIPT_BYTES_PER_LINEAGE` bytes; any other result is kept as a
  hash only and replays as if its receipt had been purged.
- A repeated call whose result text is stored returns those bytes exactly,
  applied or rejected, and runs nothing.
- A repeated read-safe call whose receipt was purged runs again, and its result
  carries `replayed: "re-executed"`. A repeated read whose earlier outcome was
  lost runs again unmarked, since the model never saw a result.
- A mutation is never issued again by the runner. A repeated mutation whose
  receipt was purged returns `EFFECT_RECEIPT_UNAVAILABLE`. One whose outcome was
  lost (a crash or restart mid-call) is reconciled from workspace state: a
  conditional write is applied when its target holds the content recorded at
  dispatch, and a patch when its target holds the content the patch produces
  from the file read just before dispatch. A delete, mkdir, or move is applied
  only when the workspace changed from the state observed just before dispatch.
  The runner reads a patch, delete, mkdir, or move target before dispatch only
  for an agent that records a session (the only kind a continuation
  reconciles); without that observation the outcome stays unknown. A delete
  whose path existed is gone, an mkdir whose path was absent is a directory, a
  move whose source existed left it for an existing destination. An end state that would also
  hold had the call failed (deleting a path that never existed, creating a
  directory that already existed) is not taken as applied. An applied outcome
  returns a result with `reconciled: true`; a write whose target still holds
  its earlier content, or an mkdir whose directory is absent, returns
  `EFFECT_NOT_APPLIED` (retryable with a new tool call); any other state
  returns `EFFECT_UNKNOWN` and the owner should inspect the affected paths
  before the work is repeated.
- `EFFECT_NOT_APPLIED` is only as strong as the executor being quiesced. After
  a runner crash, an executor process that was still running the call can
  land the mutation after reconciliation observed the workspace, so a call
  reported not applied may still appear later. Read the target before
  re-issuing a mutation whose earlier attempt was interrupted by a crash.
- The same request ID with a different payload returns `CONFLICT` without
  running, whatever the recorded outcome.
- Before a continuation's first turn, the runner settles every tool call the
  earlier transcript left unanswered, because the model would otherwise issue
  the same intent again under a new tool call ID that the ledger cannot match.
  It looks each call up in the lineage's ledger, reconciles a mutation whose
  outcome was lost as above, and the runtime closes the call with the result:
  an applied or rejected call gets its stored result, a mutation that did not
  land gets `EFFECT_NOT_APPLIED`, and an undecidable one gets `EFFECT_UNKNOWN`,
  which tells the model the effect may have landed and to read the target
  before any retry. The transcript keeps the model's raw arguments while the
  runtime dispatched them after dropping optional nulls and coercing string
  numbers and booleans, so the two are compared in a form those steps do not
  change. A call whose arguments still differ from the payload recorded for
  its request ID (a provider reused the ID, or a coercion the comparison does
  not model) never gets that payload's result and is never reported as not
  run: a mutation that reached the executor gets `EFFECT_UNKNOWN`, and one
  that did not keeps the generic interruption. A call that never reached the executor, a read whose result is not
  retained, or a tool call ID left unanswered more than once in the transcript keeps the generic interruption.
  A reply that stopped with `error` or `aborted` never ran its calls and is
  left out of the model's context on replay, so its calls are neither closed
  nor settled.
  At most 64 outcomes are carried, each bounded in size; a larger stored result
  is summarized.
- The durable engine needs no such transcript step. Its request ID is the
  durable task ID, which a resume keeps, and it reruns every interrupted tool
  call, mutations included, under that ID. The ledger then answers the rerun
  as a repeated call (stored result, reconciled outcome, `EFFECT_NOT_APPLIED`,
  `EFFECT_UNKNOWN`, or `EFFECT_RECEIPT_UNAVAILABLE` for a purged receipt), and
  runs a call that never reached the executor for the first time. A call in
  flight when the run was killed is therefore settled rather than handed to the
  model as a bare interruption that it would issue again under a new ID. A
  cancelled predecessor's unfinished calls are aborted, never rerun.
- Only the agent of the current runner epoch and agent generation can record an
  outcome, add usage, or append session messages; recording an outcome also
  needs the active workspace generation, and an agent that a successor
  continued can do none of these.
  Receipts are kept for the session retention and deleted with the workspace's
  sessions.
