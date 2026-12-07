# ADR 0004: Advisory Decision Plane for Semantic Routing and Failure Diagnosis

- **Status:** Accepted
- **Date:** 2026-10-15
- **Related Issues:** Issue #217 (this feature). It builds on the existing
  TypeSafe skill suggester and does not relax
  [ADR 0001](0001-multi-tenant-isolation-and-haas-ladder.md).

## Context

The harness makes many small semantic choices with hand-written rules: lexical
search ranking for MCP gateway tools, and regex classification of GitHub CLI
failures. Rules are predictable but brittle. A query that describes a tool in
different words ranks the right tool low. A failure that matches no rule comes
back as the generic `GITHUB_ACTION_FAILED`, which tells the caller nothing about
whether a retry, a credential refresh, or a human is needed.

A typed semantic model such as TypeSafe Jev answers bounded questions (pick one
option, yes/no, a score) with calibrated probabilities in a few hundred
milliseconds. Sending harness state to a third party, though, is a new egress
path for workspace output, and a model must never become an authority that
grants access.

## Decision

Add a provider-neutral **Decision Plane** in the runner. A caller submits
redacted state and typed questions for one *purpose*, and gets typed answers
with confidence back, or a deterministic fallback.

### It advises and never authorizes

- Deterministic policy runs first and stays the authority. The MCP gateway
  removes denied and disabled tools *before* ranking. The plane may only reorder
  the lexical pool it was offered, and the API rejects any ordering that is not
  an exact permutation of that pool.
- The GitHub classifier keeps its `code` and `retryable`. A diagnosis is added
  as `data.diagnosis` (always `advisory: true`), and only when the classifier
  fell through to its generic code.
- Every failure path (purpose off, no key, redaction failure, timeout, caller
  cancellation, rate limit, HTTP error, malformed or out-of-range answer, low
  confidence) returns
  the deterministic result. The plane never throws into its caller.

### It is off until the owner opts in twice

`DECISION_PLANE_PURPOSES` enables purposes instance-wide and defaults to empty.
`TYPESAFE_EGRESS=off` closes every purpose regardless, because the plane shares
the TypeSafe key and endpoint with the skill suggester.
A call is also made only for an owner who has stored a TypeSafe integration key,
which is the same key the skill suggester uses. Only implemented purposes are
accepted. A purpose reserved in the contract but not yet implemented is
rejected by configuration; the amendments below list each purpose as it is
accepted.

### Credentials and data stay in the runner

The provider key is decrypted in the runner, which already holds integration
credentials. The API only calls the internal `decision_rerank_tools` operation
and receives an ordering. State is redacted fail-closed before it is sent: the
workspace secret snapshot, model-provider credentials, the provider key itself,
and the transient GitHub token are removed together with known credential
shapes. Text is redacted whole before it is shortened, so a cut cannot split a
secret into a fragment no rule recognises. If redaction fails, nothing is sent. Request bodies, timeouts, and
per-owner call rate are bounded in the code.

### Decisions are observable without recording content

Each evaluation writes one `decision.evaluated` audit row with scalar fields
only: purpose, provider, model, outcome, fallback reason, selection, confidence,
policy effect, latency, sizes, and tokens. Prompts and answers are never
persisted. In-memory metrics per purpose (fallback rate, latency p50/p95, low
confidence, tokens) are served at `GET /api/v1/decision-plane/status`.

## Evidence

The benchmark harness `test/benchmarks/decision-plane.bench.test.ts` uses golden
fixtures in `test/fixtures/decision-plane/`. Its offline suite always runs, and
`npm run bench:decision-plane` adds the live provider when `TYPESAFE_API_KEY` is
set. The live run recorded on 2026-10-15 against `jev-1.13.0`:

| Measure | Deterministic | With Decision Plane |
| --- | --- | --- |
| Routing top-1 (16 queries) | 68.8% | 100% |
| Routing top-3 | 87.5% | 100% |
| Generic-fallback failures left unnamed (11 cases) | 100% | 18.2% (one is genuinely unknown, one abstained below confidence) |
| Correct kind on nameable failures | — | 90% |
| Latency p50 / p95 | — | ~100 ms / ~300 ms |

The fixtures are small and hand-written. They show that the mechanism works and
stays safe, not how well it generalizes. An unreachable provider falls back on
every call; that path is checked offline.

## Consequences

- Owners who opt in send redacted query text and failure output tails to the
  TypeSafe endpoint. That egress is documented in the
  [security model](../security-model.md#decision-plane).
- A search is slower by one bounded provider call. The gateway still answers
  lexically when the plane is off, slow, or wrong.
- Later purposes from issue #217 (agent supervision, risk gating, context and
  test selection) reuse the same interface, fallback, and audit shape. Each one
  needs its own implementation and benchmark before it is accepted in
  configuration.

## Amendment: execution risk (2026-10-19)

`execution-risk` is the third accepted purpose (issues #333 and #417). It is the
`DecisionAdvisor` of the agent policy gate
([ADR 0006](0006-policy-governed-coding-agents.md)) and follows every rule
above: it advises only, and a failure is a deterministic fallback, never a
pass. It is consulted only when a coding run's broker executes an
`advisor_or_approval` action that passed every deterministic check; the
provider then receives the redacted typed summary listed in the
[security model](../security-model.md#decision-plane) (counts, flags, a command
category, the package ecosystem from a fixed list, and an unsalted truncated
SHA-256 digest of the argv), never paths, arguments, names or agent text. Two
things differ from the first two purposes:

- **A third opt-in.** Besides the purpose list and the owner's key, the global
  agent policy must enable the advisor. The policy also holds the risk
  threshold, the confidence floor and whether a failure falls back to approval
  or to deny, so simulation and execution read the same setting.
- **Its fallback can be stricter than the deterministic result.** Without the
  advisor the gate sends an `advisor_or_approval` action to a human, so every
  failure does the same, or denies the action if the owner chose that. The
  provider sees only a typed summary of the action, with no path, argument or
  name.

The offline benchmark replays `test/fixtures/decision-plane/execution-risk.json`
and checks that an undecided provider never clears an action. The live run
reports agreement with the owner's expected outcome and the count of missed
escalations; no live numbers are recorded yet.

## Amendment: context selection (2026-12-07)

`context-selection` is the fourth accepted purpose (issue #333). The contract
reserved it as `context-relevance`; it was renamed before any release accepted
it, so no configuration or audit row ever carried the old value. A caller
offers a task and a list of candidates in its own deterministic order, and gets
back an ordering of the same candidates. It follows every rule above:

- **Reorder only.** Candidates are addressed by position on the wire, so ids
  never leave the runner and an answer can only name an offered candidate. The
  runner builds the order from typed answers (one choice and one yes/no per
  candidate, each naming the candidate only by its position key) and discards anything that is not an exact permutation of the
  offered ids; callers apply an order only through the same check. It never
  adds, drops or invents a candidate, and the caller keeps its own bound.
- **Bounded and redacted.** Up to 24 candidates are ranked per decision; later
  candidates keep their deterministic order after the ranked head. The task
  and each candidate text are redacted whole, with the caller's per-call
  secrets, before they are cut to 2,000 and 300 bytes (UTF-8, counted after
  JSON escaping). Each candidate text is sent once, as its option of the
  choice question; the yes/no questions name it only by its key. The largest
  request (24 candidates, any text) stays under the provider's 4,096-byte
  state cut, 400-byte criterion cut and 16,384-byte body limit; a test sends
  that request through the real provider with the network stubbed. The provider redacts every caller text again, question
  wording included.
- **Not in the autonomous profile.** It sends project knowledge text, so the
  `autonomous` deployment profile leaves it out until it has an owner-level
  switch; an operator lists it in `DECISION_PLANE_PURPOSES` explicitly.
- **Deterministic fallback.** Purpose off, no key, redaction failure, timeout,
  malformed answer, or a top relevance below 0.2 returns the caller's order.
  The audit row records the position key of the top candidate (`c3`), never an
  id or text.

The offline benchmark replays `test/fixtures/decision-plane/context-selection.json`
and checks permutations and the unreachable-provider fallback. The live run
recorded on 2026-12-07 against Jev with the final request shape (8
hand-written cases, the relevant note never first in deterministic order):
top-1 0% deterministic vs 100% ranked, top-3 12.5% vs 100%, no fallback,
latency p50 / p95 ~96 ms / ~114 ms. The
fixture is small and shows the mechanism, not how well it generalizes.

## Amendment: supervision, test selection and wider failure scope (2026-12-07)

Issue #333 adds three purposes: `supervision`, `test-selection` and
`failure-diagnosis`. Each follows
every rule above: off unless named in `DECISION_PLANE_PURPOSES`, a call only
for an owner with a TypeSafe key, fail-closed whole-text redaction, a
deterministic result on every failure path, and one scalar-only
`decision.evaluated` row per evaluation. The context-selection purpose lands
separately.

- **`supervision`** suggests `continue`, `steer` or `cancel`, with a confidence
  and a looping probability, for an agent run. The provider sees only counters
  the runner computes (tool calls, failures, the failure streak, successful
  mutations, distinct calls among the last twelve, elapsed seconds, the
  stuck-loop guard's repeat count and whether it already steered) and, per
  recent call, a fixed operation name and a runner error code. No tool output,
  argument, path, prompt or model text is part of the state. A run is judged
  only when the runner's own deterministic rule sees a stall pattern (a failure
  streak, a repeated identical failure, or a window of repeated calls), at most
  ten times per run and spaced in calls and time, in the background so no tool
  call waits on it. The suggestion is shown as `advisory: true` in
  `agent_status.supervision.advice`. **Nothing acts on it**: the runner never
  steers or cancels a run because of it, and the deterministic stuck-loop guard
  keeps its thresholds whatever the plane says. An answer below the confidence
  floor is recorded as an abstention and shown nowhere.
- **`test-selection`** ranks the tests a caller names (2 to 40 candidates) by
  how likely a diff affects them, from changed paths and redacted, shortened
  hunks. Candidates are addressed by position, so a test name is never a key
  or an audit value. Budgets are UTF-8 bytes after JSON escaping, cut on code
  point boundaries: each test name is sent once, cut to 120 bytes, and the
  state (changed paths, hunks) stays under the provider's 4,096-byte state cut,
  so 40 candidates of any text stay under its 16,384-byte body limit. The result must be an exact permutation of the candidates
  with the likely-affected tests a subset of them, ties keep the caller's
  order, and every fallback (including an answer where no candidate reaches
  the relevance floor) returns the caller's own order. It orders work; it never
  replaces the full test gate. No shipped path calls it yet: it is the runner
  internal operation `decision_select_tests`, not an MCP tool or a Dashboard
  action, for a later verifier or client to adopt.
- **`failure-diagnosis`** is its own purpose rather than a widening of
  `failure-classification`, because it sends data that purpose never sent
  (command output, agent terminal reasons): an instance that already lists
  `failure-classification` sends neither until the operator opts in. It covers
  a finished synchronous `exec_run` or `bash` workspace command whose exit status the deterministic
  exit classification can only call `EXEC_NONZERO_EXIT` (124, 126, 127 and
  signal exits keep their own names and are never sent), and an agent run whose
  terminal reason the deterministic classifier calls `UNCLASSIFIED`. The exit
  code, `terminalReasonCode`, verdict and next action stay authoritative; the
  plane only adds `data.diagnosis` beside them. An agent diagnosis is made on
  the first `agent_result` read of that generation and cached in a bounded
  process-local map, so polling causes one evaluation per run. Only a
  definitive outcome is cached (a diagnosis, or an answer the plane refused); a
  transient fallback such as a timeout, rate limit or connection error is asked
  again on a later read. A command diagnosis never pushes the reply past the
  API's request timeout: it is skipped when less than one provider call plus
  five seconds is left, and the recent-failure count is kept per command, not
  per workspace. Agent tool calls that go through the agent proxy are not
  diagnosed.

The offline benchmark replays `supervision.json`, `test-selection.json` and
`failure-scope.json` and checks that an unjudged run is never sent, that a
low-confidence answer leaves no advice, that a ranking is always a permutation
of the caller's tests, and that an indifferent or unreachable provider keeps
the caller's order. The live run recorded on 2026-12-07 against the TypeSafe
Jev provider:

| Measure | Result |
| --- | --- |
| Exec and agent failures named correctly (10 cases) | 100% (the one genuinely unknown case answered `unknown`) |
| Supervision agreement with the owner's choice (4 judged cases) | 1 agreed, 3 abstained below the confidence floor, none disagreed |
| Test selection: hand-picked tests in the first k places (3 cases) | 2 of 3 cases at or above 50% |
| Test selection: tests marked likely affected | none (top relevance about 0.35 in every case) |
| Latency p50 / p95 (these purposes) | ~80 ms / ~100 ms |

Supervision and test selection are therefore mechanisms, not yet useful
signals: the provider commits rarely and calibrates test relevance low. Both
are safe in that state, because supervision only shows advice and abstains
otherwise, and test selection only reorders.

The `autonomous` deployment profile enables a fixed allowlist
(`AUTONOMOUS_DECISION_PURPOSES`): `failure-classification`, `mcp-routing` and
`execution-risk`. `supervision`, `test-selection`, `context-selection` and
`failure-diagnosis` each send data those three never send, so each stays an
explicit operator opt-in, and a purpose added later is never enabled by an
upgrade.
