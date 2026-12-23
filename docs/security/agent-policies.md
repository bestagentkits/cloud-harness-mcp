# Agent policy security

Part of the [security model](../security-model.md).

## Decision plane

The Decision Plane ([ADR 0004](../adr/0004-decision-plane.md)) is a second path,
after the skill suggester, by which harness state can reach the TypeSafe
endpoint. It is closed unless `DECISION_PLANE_PURPOSES` names a purpose *and*
the owner has stored a TypeSafe integration key.

- **Advisory only.** It can reorder MCP gateway search results that permission
  filtering already allowed, and it can attach `data.diagnosis` to a generic
  GitHub failure. It cannot add a tool, change an error code or `retryable`,
  retry anything, or grant access. The API rejects an ordering that is not an
  exact permutation of the candidates it sent. For `execution-risk` it can
  only keep or escalate an agent action the policy already marked
  discretionary; see [Agent execution policies](#agent-execution-policies).
  For `context-selection` it can only reorder the candidates a caller
  offered: the runner builds the order from typed per-candidate answers,
  discards any order that is not an exact permutation of the offered ids, and
  otherwise keeps the caller's deterministic order and bound.
  With the separate `failure-diagnosis` purpose, the same `data.diagnosis` can sit beside a generic `exec_run` or `bash`
  exit (`EXEC_NONZERO_EXIT`) and an `UNCLASSIFIED` agent terminal reason in
  `agent_result`; the exit code, reason code and verdict do not change.
  `supervision` only shows an `advisory: true` suggestion in
  `agent_status.supervision.advice`: the runner never steers or cancels a run
  on it, and the deterministic stuck-loop guard is unaffected.
  `test-selection` can only reorder the tests a caller named and mark a subset;
  every fallback keeps the caller's order, and it never replaces running the
  tests.
- **What leaves the runner.** For `mcp-routing`: the search query plus the
  names and shortened descriptions of the allowed candidate tools. For
  `failure-classification`: the action name, exit code, network profile, and a
  tail of the stderr and stdout. For `execution-risk`: a typed summary of the
  action (its class, counts of touched, test, manifest, CI and hidden paths, a
  command category with its argument count and a short digest (the first 16 hex
  characters of an unsalted SHA-256 of the argv, so it is deterministic and a
  guessed low-entropy command can be confirmed against it), whether the
  command runs `git push`, whether a branch or network host is named, the
  package ecosystem from a fixed list (anything else is `other`), diff size
  and test result). Paths, arguments, branch, repository and package names and the
  action's free-text reason are not sent. For `context-selection`: the
  caller's task text (at most 2,000 bytes) and a short text per candidate (at
  most 300 bytes, up to 24 candidates, each sent once); candidate ids stay in
  the runner and candidates are addressed by position, so the largest request
  stays under the provider's 16,384-byte body limit. Its caller, the project
  knowledge block, sends the agent's task, the repository URL's last path
  segment (never its host, owner, query or fragment) and each knowledge
  item's scope, kind, title and the start of its content, and only when the
  newest-first block does not fit whole. For `supervision`: counters of the
  run (tool calls, failures, the failure streak, successful mutations,
  distinct recent calls, elapsed seconds, the stuck-loop guard's state) and,
  for each of the last twelve calls, a fixed operation name and a runner error
  code; no output, argument, path, prompt or model text. For `test-selection`:
  the changed paths (at most 1,200 bytes), diff hunks (each cut to 800 bytes,
  at most 2,600 bytes in all) and candidate test names (up to 40, each cut to
  120 bytes and sent once) the caller supplied; sizes are UTF-8 bytes after
  JSON escaping, so the largest request stays under the provider's
  16,384-byte body limit. For `failure-diagnosis`: the operation label, the
  deterministic code and exit status, a count of recent failures of the same
  command, the network profile, and the redacted last 1,500 characters of a
  failed command's merged output; or, for an agent run, a fixed runtime label,
  the terminal status and the redacted last 1,500 characters of the stored
  terminal reason. The runner redacts a terminal reason whole before storing
  it, cut to 2,000 UTF-8 bytes, and stores a fixed placeholder if redaction
  fails. `failure-classification` alone sends neither.
  Repository contents are never sent beyond the diff hunks a `test-selection`
  caller chose to pass. The `autonomous` deployment profile enables none of
  `context-selection`, `supervision`, `test-selection` or `failure-diagnosis`.
- **Redaction fails closed, and comes before any cut.** Output and
  descriptions are redacted whole and only then shortened, so a secret that
  straddles the cut is replaced, never left as an unrecognised fragment. Every
  purpose removes the TypeSafe key, model-provider credentials, and known
  credential patterns (bearer tokens, prefixed API keys, JWTs).
  `failure-classification` and `failure-diagnosis` also remove the workspace
  secret snapshot and the
  transient GitHub action token, and a `context-selection` caller passes the
  secrets of the workspace it ranks for. The provider redacts every caller
  text a second time before egress, question wording included. If any of those cannot be read, nothing is
  sent. The key and endpoint allowlist stay in
  [`apps/runner/src/decision-plane/jev-provider.ts`](../../apps/runner/src/decision-plane/jev-provider.ts),
  inside the runner.
- **Bounded and auditable.** Timeout, body size, and per-owner rate limits are
  owned by
  [`apps/runner/src/decision-plane/decision-plane.ts`](../../apps/runner/src/decision-plane/decision-plane.ts).
  Each evaluation leaves one scalar-only `decision.evaluated` audit row; a
  burst refused by the rate limit is audited once per owner per minute and
  counted in full in the metrics. Prompt text and answers are not stored; a
  `test-selection` row records only how many tests were marked, never a test
  name. The
  metrics at `GET /api/v1/decision-plane/status` are in-memory, instance-wide
  aggregates, not per owner, and reset when the runner restarts.

## Capability presets and interactive agents

A capability preset (`research`, `safe-coding`, `ship-pr`, `full-autonomy`,
ordered from narrowest to widest) is bound by the owner to the Global or a
Project execution policy. It never grants anything by itself:

- **Only the owner binds a preset, and binding one is a weakening.** It is a
  field of the owner-authored policy document, saved through the usual
  Dashboard routes. Binding a preset where none was, raising it or removing it
  counts as a weakening that needs the owner's `weakeningDigest` confirmation
  and creates a normal policy revision; lowering one does not. A project preset
  may only narrow the global one; a wider one is refused at save and ignored in
  evaluation.
- **A caller may only narrow.** `agent_spawn.preset` must be at or below the
  bound preset. The admission
  ([`action-broker.ts`](../../apps/runner/src/agent-governance/action-broker.ts),
  `admitInteractive`) runs inside the spawn's reservation transaction and fails
  closed: coding and policies on, one GitHub checkout, the workspace
  environment's project active, a bound preset, and a gate `ALLOW` for reading
  the repository under the budget's concurrency limit. The project comes from
  the workspace environment in the metadata store and the repository from the
  checkout URL; prompts, repository files, tool inputs and webhook payloads
  cannot select the preset, project or revision.
- **A ceiling in the gate.** The gate
  ([`gate-evaluator.ts`](../../apps/runner/src/agent-governance/gate-evaluator.ts),
  step 2b) intersects the policy's bound preset with the preset a run was
  admitted under and denies, before any rule is read, an action class the
  preset does not admit (`PRESET_CLASS_EXCLUDED`), a `research` command whose
  programs are not all data-only, or that tells a data-only program to write a
  file (`sort -o`, `uniq IN OUT`; `PRESET_COMMAND_EXCLUDED`), a change to a
  dependency manifest of any ecosystem, which counts as `package_install`
  (`PRESET_CLASS_EXCLUDED`), and any change to a CI definition or a secret file
  such as `.env`, a private key, `kubeconfig`, Terraform state or a credential
  directory (`PRESET_PROTECTED_PATH`). The protected-path deny applies under
  every preset, `full-autonomy` included, even where the policy's path scope
  admits the file. This is deliberately stricter than the rules: a preset run
  must not rewrite the checks that judge its own work or touch credentials, and
  the deny also covers a file that `exec_run` wrote, because the commit and push
  path checks see it. The classes each preset
  admits are `CAPABILITY_PRESET_CLASSES` in
  [`agent-policy-api.ts`](../../packages/contracts/src/agent-policy-api.ts). The
  preset bounds every action under the policy, automations included; the
  policy's own denies, scope, approvals and budgets still apply below it.
- **Activation is an ordinary edit.** Activating a preset in the Dashboard
  fills the draft from `presetGlobalPolicy` or `presetProjectPolicy`: an
  explicit `allow` default for each admitted class on Global, or a project
  restricted to the admitted classes. Scope, budget and approvals stay the
  owner's, and the save shows the runner's weakening diff like any other.
- **The same broker as coding automations.** An admitted agent is bound to its
  pinned revisions and workspace generation in `interactive_coding_runs`. Its
  edits, `exec_run`, Git reads, `github_read` and the mission operations go
  through the coding broker exactly as a coding workflow's do (receipt, trace span, revocation, budget,
  kill switch); `REQUIRE_APPROVAL` fails closed. Other agents of the same
  workspace keep the behaviour they had without presets and cannot reach the
  brokered tools. A spawn without a preset is unchanged.
- **`ship-pr` publishes through the runner, never the agent.** With
  `agent_spawn.ship` (`verifyCommand`, `baseBranch`, the caller's explicit
  argument, refused below `ship-pr`) the run
  ([`interactive-coding.ts`](../../apps/runner/src/interactive-coding.ts)) first
  records the checkout's HEAD as its base, which must be exactly the remote
  base branch's commit (`BASE_UNVERIFIED` otherwise, so the pull request can
  hold no commit nobody gated). Once the agent succeeded, the coding engine's
  runner-owned steps run unchanged: verify, gated commit, create-only push of
  that commit to a new `agent/preset-<run>` branch through the push verifier,
  and the pull request, each with its receipt. Repository credentials stay in
  the runner's push helper; a verify command the gate would refuse is refused
  at admission. There is no owner wait for an interactive run, so a step held
  for approval fails closed (`ACTION_DENIED:APPROVALS_DISABLED`). A run that
  does not ship ends with its agent.
- **A remediation run updates only its ship run's own branch, by
  compare-and-swap.** `agent_spawn.remediate: {runId}` (`ship-pr` or
  `full-autonomy`, behind `AGENT_REMEDIATION_ENABLED`) lets a run fix failed
  checks or requested changes on a ship run's pull request. Lineage is proven
  only from the runner's own record: when a ship run's pull request opens, the
  runner leases the `agent/` branch it created, with the commit it pushed
  there, in `interactive_branch_leases`, bound to that run id, workspace,
  repository and project. The branch, the commit to move from, the verify
  command and the pull request all come from that lease, never from the
  caller, the agent, a fresh remote read, a CI log or a review comment, which
  stay untrusted input to the agent. The admission refuses, before any agent
  exists, a run id without a lease in this workspace (`LEASE_NOT_OWNED`), a
  merged pull request (`LEASE_STALE`), a lease another run still holds
  (`REMEDIATION_BUSY`), and an exhausted attempt bound (`REMEDIATION_LIMIT`).
  Attempts are counted durably when a run is admitted, in the spawn
  transaction, so a restart or a replayed spawn cannot hand one out twice. It
  also refuses a policy or preset whose pure gate would not allow the update
  push now (`ACTION_DENIED`). The update push is its own gate class,
  `update_branch`, admitted by the `ship-pr` and `full-autonomy` presets
  only. A policy saved before the class existed does not allow it, so updates
  fail closed until the owner re-applies the preset, which is a confirmed
  weakening. The gate also denies, as a platform invariant whatever the
  policy's branch scope says, an update of a branch outside `agent/` or one
  carrying a command or paths. The run must start on the leased commit, in
  the checkout, on the remote and as the head of its still-open pull request
  (`LEASE_STALE`). A pull request merged or closed on GitHub outside the
  runner, or one the merge step put in a merge queue (where an update push
  would drop it), closes the lease for good. It re-runs the verify
  command, commits on top of the leased commit, and pushes through the push
  verifier, which requires that commit as the only parent, so the update is a
  fast-forward. The push itself is `--force-with-lease` with that exact
  expected commit, a compare-and-swap that never overwrites a branch someone
  else moved (`LEASE_STALE`, nothing pushed). The update push is re-gated
  against the run's pinned revisions, so a policy or preset narrowed mid-run
  refuses it (`POLICY_STALE` or `PRESET_CLASS_EXCLUDED`). A replay after a
  lost answer is recognised by the push's idempotency key or by the branch
  already holding the run's commit, and never pushes twice. Turning
  `AGENT_REMEDIATION_ENABLED` (or `AGENT_CODING_ENABLED`) off fails running
  remediation runs before they push. The update push itself neither reads nor
  waits on the pull request's checks or reviews: the compare-and-swap is the
  authority on what it may move, and the next ship-pr or full-autonomy step
  (a human review, or the merge readiness checks) judges the result. Like the
  create push, verify binds to the working tree the agent left, not to a tree
  hash.
- **`full-autonomy` merges only under a fail-closed check.** The `merge`
  action class is admitted by `full-autonomy` alone, and the gate denies it
  without the Project's explicit `autoMerge` opt-in
  (`AUTO_MERGE_NOT_ENABLED`; the global policy cannot opt in, and adding the
  opt-in is a confirmed weakening). After the pull request opened, the merge
  step ([`interactive-merge.ts`](../../apps/runner/src/interactive-merge.ts))
  reads the pull request, its reviews, the base branch's protection (through a
  runner-internal helper action, not an MCP tool) and the head commit's checks
  from GitHub. It merges, pinned to the verified commit, only when all of
  these hold:
  - The base is protected and requires checks.
  - Every required check is green on that exact commit. A check the protection
    binds to a GitHub App counts only that App's check runs; anything else
    under its name is `MERGE_CHECK_SOURCE_MISMATCH`.
  - No review requests changes.
  - Unless the Project turned `requireApprovingReview` off, someone other than
    the identity that opened the pull request (not a bot) approved that commit.
    Otherwise the run ends with `MERGE_REVIEW_REQUIRED` after the wait bound.

  The review default exists because the required checks run code the agent
  wrote: without a human review, an agent can change a test or build script so
  that its own checks pass. Turning the review off is a confirmed weakening.
  The review is only independent of the agent while the executor holds no
  GitHub credential. An owner-created `GH_TOKEN`/`GITHUB_TOKEN` runtime secret
  lets the agent approve its own pull request as the owner (when a GitHub App
  opened it), so it voids the review guarantee; that token could already push
  and merge directly. Do not combine it with an auto-merge Project.
  The harness's GitHub App must not be a bypass actor of the branch protection,
  or GitHub skips its own enforcement for the merge. Anything unreadable or
  unrecognised is `MERGE_STATE_UNKNOWN` and never merges, and a refusal leaves
  the pull request open. A merge-queue entry completes with `MERGE_QUEUED` and
  no merge commit. The threat model is in
  [ADR 0011](../adr/0011-full-autonomy-auto-merge.md).

## Agent execution policies

Coding-agent execution policies are owner-authored
([ADR 0006](../adr/0006-policy-governed-coding-agents.md)) and sit behind
`AGENT_POLICIES_ENABLED`. The policy store, the gate evaluator and the
Dashboard simulation sit behind that flag. Enforcement is the coding broker
(`AGENT_CODING_ENABLED`, see [Coding automations](events-and-automations.md#coding-automations)), which
calls the same evaluator through the `GateEvaluator` port for every action of
a coding run or of an interactive agent spawned with a capability preset
([Capability presets](#capability-presets-and-interactive-agents)). Other
agents are not governed by a policy, so there a saved policy changes
simulation results only.

- **One authority.** Only the owner writes policy, through owner-authenticated
  Dashboard routes with the usual Origin and CSRF checks. The principal comes
  from the session and the project from the route path, after the body is
  read. Webhook payloads, repository files, agent output and request bodies
  cannot select the principal, the project or the policy.
- **Projects only narrow.** A project policy may remove classes, add denies or
  mandatory approvals, shorten scope lists and lower budgets. A save that
  widens the global policy is refused, and evaluation ignores any widening
  field. A project can choose a class's effect only where the owner marked the
  class delegable. A policy for a project that no longer exists denies every
  action bound to it, and its effective-policy preview is empty.
- **One pure gate.** The simulation and the coding broker use one frozen
  evaluator instance and the same resolved snapshot and advisor availability,
  so a simulation returns what execution will start from. The one difference
  is the advisor: a discretionary action shows as pending (`ADVISOR_REQUIRED`,
  which is REQUIRE_APPROVAL) because the advisor's answer exists only at
  execution time. A simulation never calls the advisor. The descriptor's
  free-text reason is never read.
- **The advisor can only keep or escalate.** The Jev execution-risk advisor
  runs only when three opt-ins hold: the owner stored a TypeSafe key, the
  operator listed `execution-risk` in `DECISION_PLANE_PURPOSES`, and the
  global policy's `advisor.enabled` is true. A project may turn it off or make
  it stricter, never enable or loosen it, and enabling or loosening it is a
  weakening the owner confirms. It is asked only about an
  `advisor_or_approval` action that passed every deterministic check, and a
  confident low-risk answer is the only thing that lets that action run
  without a human. Every other outcome (advisor off or unconfigured, timeout,
  rate limit, invalid answer, low confidence, redaction failure) applies the
  policy's fallback: approval by default, or deny. An action whose paths touch
  a root CI/workflow file or a dependency manifest or lockfile is never sent
  to Jev: the advisor escalates it locally (`sensitive_paths`) and the policy's
  fallback applies, because a CI change runs with repository secrets and a
  dependency change is a supply-chain change, so a model's answer never clears
  it. The
  decision records the Jev decision id, risk and confidence, or the fallback
  reason. No answer
  lowers a deny or a required approval, including
  `PLATFORM_COMMAND_UNANALYZABLE`. The gate itself enforces the confidence
  floor, so no advisor implementation can clear an action with a `no_change`
  below it. Jev is told the class the gate judged (`publish_branch` for a
  declared class whose command runs `git push`), never only the declared one.
  The coding broker makes the execution-time call (`AgentPolicyService.decide`)
  for a coding run's actions (a lockfile install runs only on a plain `ALLOW`
  and never consults the advisor), so with the three opt-ins each qualifying
  action sends TypeSafe the redacted, runner-computed `execution-risk` summary
  listed under [what leaves the runner](#decision-plane); when redaction cannot
  complete nothing is sent and the fallback applies.
- **Platform invariants have two outcomes.** Credential and Docker access,
  network escalation, paths outside the workspace and privilege escalation
  deny before any policy is read. A command is an argv run through execve,
  with no shell, and the gate reads only argv: it unwraps the launchers whose
  options it knows exactly (such as `env`, `nice`, `timeout`, `xargs`,
  `setsid`, `npx`, `npm exec` and `busybox`) and reads each wrapped program.

  Shell strings are never analysed; they always require approval. A shell
  given `-c`, `env -S`, `npx -c`, `bun exec`, `eval`, `source` and an
  interpreter's inline code are all unanalyzable, whatever the string
  contains. Run commands as argv to keep them readable.

  The gate is a policy layer, not a sandbox. A program it does not know is a
  leaf command: when the owner's command scope admits it, the gate does not
  model whether its arguments make it run something else (a test runner's
  plugin option, a build tool's hook). Containment for that comes from the
  executor restrictions owned by `apps/runner/src/workspace-service.ts`, and
  in the coding flow the runner, not the executor, pushes branches and opens
  pull requests. The analysis itself lives in
  `apps/runner/src/agent-governance/command-analysis.ts`.

  A container runtime or privilege tool in program position, or the Docker
  socket handed to a program, is a definite match and denies. Inside a shell
  string, such a program at the start of a command also denies, and a
  `git push` there is treated as a push of unknown refs, so the publish policy
  and branch scope deny it. A command the analysis cannot read exactly is not
  denied: it needs owner approval with `PLATFORM_COMMAND_UNANALYZABLE`. That
  approval is mandatory, so no advisor answer, project rule or delegation
  lowers it, while a hard deny, a scope deny or the `publish_branch`
  evaluation of a detected push still wins. Besides shell strings, the
  following are unanalyzable:
  - setting an environment variable (a leading `NAME=value` or
    `env NAME=value`) outside a short safe list (`CI`, `NODE_ENV`,
    `FORCE_COLOR`, `NO_COLOR`, `TZ`, `LANG`, `LC_ALL`, `DEBUG`, and the npm
    settings `loglevel`, `color`, `progress`, `fund`, `audit`,
    `update_notifier` and `yes`), since variables such as `PAGER`, `EDITOR`,
    `LESSOPEN`, `GIT_*` or `npm_config_call` make a program run another one;
  - an unknown launcher option;
  - a program name containing shell syntax;
  - a shell or interpreter reading standard input;
  - a `git -c` setting outside a small safe list, or a git alias;
  - an unknown program given a shell, launcher, git, interpreter, container
    or privilege name as an argument (an option's value only counts when it
    names a shell, launcher, git, container runtime or privilege tool);
  - nesting beyond the analysis bounds.

  `command -v` and `command -V` only look a name up and are not a match.
  Data-only programs (`grep`, `rg`, `cat`, `echo`, `jq` and similar) are never
  treated as running their arguments, unless an option tells them to run a
  program (`rg --pre` or `-z`, `sort --compress-program`, `diff --paginate`).
  A tool whose program execution argv cannot show, such as `less` with its
  lesskey file, is not data-only.
  The analysis does not read the content of files a command runs (a script, a
  Makefile, a package script, git hooks). The executor's isolation stays the
  boundary for those, and the gate is defence in depth.
- **Branches are checked, not trusted.** Branch names must pass the basic
  `git check-ref-format` rules. A command that runs `git push` is also judged
  as `publish_branch`, and the stricter decision wins, so declaring it as
  another class cannot avoid a publish hard deny, approval or rule. A push
  must declare a branch and name an explicit refspec. Every pushed refspec
  must target that branch inside the branch prefixes, and `--all`,
  `--mirror`, `--tags` and deletions are refused.
- **Advisors only escalate.** An advisor may answer `no_change` or `escalate`.
  A discretionary action stays at REQUIRE_APPROVAL until a valid `no_change`
  arrives; a missing or malformed answer escalates. No advisor, project or
  prompt can override a hard deny or a mandatory approval.
- **Weakening is explicit and recorded.** A save, rollback or removal that
  loosens the effective policy requires a confirmation bound to a digest of
  the weakening list the owner reviewed, the operation (save, rollback or
  removal), the global revision, the target head version and the highest
  version the policy ever had. A confirmation given before another save or
  removal, or for another operation, is refused. The digest covers only a list
  shown in full: a change with more weakenings than one review can show is
  refused and must be made in smaller steps. A stale client gets a version
  conflict before any policy check. Revisions are
  immutable, the head moves by compare-and-swap, and every change is audited.
  Simulations are read-only and not audited.
