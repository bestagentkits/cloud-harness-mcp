# Events and automation security

Part of the [security model](../security-model.md).

## MCP Events webhook egress

[MCP Events](../mcp-api/approvals-events-and-automations.md#mcp-events-webhook-delivery) add a second
principal-chosen API egress destination: the webhook callback URL a client
passes to `events/subscribe`. The boundary reuses the gateway's address policy
and adds these decisions:

- **The API dials; the runner never does.** The runner records events in its
  state database and leases due deliveries, with their unsealed signing
  secrets, to the API over the service-token channel. Only the API's egress
  network reaches a callback.
- **Callback URLs are public HTTPS only.** No embedded credentials, no
  fragment, and no loopback, private, link-local, CGNAT, or metadata target.
  The URL is validated at subscribe time and re-resolved and re-validated
  before every attempt, with the socket pinned to the validated addresses, so
  a hostname that later rebinds inward is never dialled. Redirects are not
  followed (a `3xx` counts as a failed attempt), and resolution, request time,
  and response size share one bound.
- **Proof of control before delivery.** A signed verification challenge must
  be echoed before a principal's first subscription to a callback URL, so a
  client cannot direct signed traffic at an endpoint it does not control.
- **Minimal payloads.** Events carry identifiers, statuses, codes, and
  timestamps, never command text, output, prompts, or messages. Recorded
  failure reasons are server-generated categories, never the receiver's
  response body; the dashboard shows only the callback origin, because a path
  can carry receiver routing tokens.
- **Sealed secrets.** Webhook secrets are encrypted with the runner keyring,
  bound to the subscription and secret generation, never returned by any
  listing, and re-sealed by the `secrets:rekey` entry point.
- **Revocation tracks the credential.** A subscription created over a managed
  API key is revoked when the next delivery is claimed after that key is
  revoked or expires. Dashboard revocation is not a block list: the client can
  re-subscribe while its credential stays valid. Subscribe, rotation,
  unsubscribe, and revoke actions are recorded in the audit log as
  `mcp_event.*` entries.

Residual risk: a principal can make the API send small signed requests to any
public HTTPS endpoint that answers the challenge. That is accepted for this
single-owner harness and is bounded by the per-principal subscription quota.
The executable owners are
[`apps/api/src/events/webhook-sender.ts`](../../apps/api/src/events/webhook-sender.ts),
[`apps/api/src/mcp-gateway/url-policy.ts`](../../apps/api/src/mcp-gateway/url-policy.ts),
and [`apps/runner/src/mcp-event-service.ts`](../../apps/runner/src/mcp-event-service.ts).

## Webhook automation ingress

Webhook automations (off unless `AUTOMATIONS_ENABLED`) let a GitHub, Linear,
Jira, or owner-signed custom webhook start a budgeted agent run. They add the
only public route that carries no bearer, Access assertion, or API key,
`/integrations/webhooks/<provider>/<connectionId>`, because those senders
cannot authenticate to Cloudflare Access. The decisions that keep that safe:

- **The signature is the authentication.** Each connection has its own secret,
  generated server-side, sealed with the runner keyring (and re-sealed by
  `secrets:rekey`), and shown once on create or rotate. The owner pastes it into
  the provider. The one exception is Linear: a webhook created on Linear's
  settings page signs with a secret Linear generates (the page cannot set one), so a Linear
  connection's create or rotate call may take that value as a write-only
  `signingSecret`. It replaces the generated secret (there is never a second
  secret to fall back to), is sealed the same way, and is never returned, logged,
  or echoed in an error or audit record; the call then returns no secret, and
  the connection summary reports only the non-secret `secretSource`
  (`generated` or `supplied`). Its
  bounds are owned by `packages/contracts/src/automations-api.ts`, and every
  other provider refuses it. The runner checks the provider's HMAC-SHA256 signature in constant time over
  the exact bytes the API forwarded uninflated and unparsed; nothing is parsed
  before it verifies. Rotation takes effect immediately with no grace window. An
  unknown, disabled, or deleted connection, a provider segment that does not
  match the connection, a bad signature, and a stale timestamp all return the
  same `401`, so the route is not an oracle for connection ids.
- **Replay is bounded per provider.** GitHub signs only the body, so a captured
  delivery is caught by delivery-id and body-digest dedupe. Linear, Jira, and
  custom deliveries must also carry a signed timestamp inside a short window
  (Linear's documented window on `webhookTimestamp`, Jira's body `timestamp`,
  and the custom `X-CloudHarness-Timestamp`, which is part of the signed text),
  so a captured body cannot be replayed once dedupe retention lapses. The
  windows are owned by each adapter. The cost is that a provider retry sent
  after the window is refused. Jira's window is wide enough to cover its
  documented retry schedule, and its retries are deduped on the webhook
  identifier, which stays the same across them.
- **Only allowlisted headers cross the boundary.** The ingress forwards the
  body and the provider's headers named in `AUTOMATION_WEBHOOK_HEADERS`, and the
  runner schema refuses any other header, so no request metadata reaches
  matching or prompts.
- **Ingress and management are separate surfaces.** The public route only
  ever calls the runner's `webhook_ingest` operation. Rule, run, and connection
  management is reachable only through the authenticated Dashboard BFF and the
  `automation_*` MCP tools ([MCP API](../mcp-api/approvals-events-and-automations.md#automation-management-tools)),
  which take the principal and scopes from the authenticated session. Connections,
  their secrets, and outbound credentials are not exposed to MCP at all, and a
  rule created over MCP is always saved disabled so the owner reviews it before
  any delivery can start a run.
- **The API only bounds the request.** The ingress is mounted only when
  enabled, checks the host, answers a malformed connection id with the same
  `401`, and keeps a process-local rate window per connection id, so traffic
  aimed at other ids cannot exhaust a real connection's window and a webhook
  burst cannot consume the MCP pre-auth budget. The runner adds
  per-connection delivery dedupe, by delivery id and by a digest of the signed
  content (the body, plus the signed timestamp for custom webhooks) so a
  captured request replayed under a new delivery id is a duplicate, and a
  per-connection delivery rate.
- **Event data is untrusted input.** Each adapter admits only label and state
  transitions (GitHub label additions; Linear transitions derived from
  `updatedFrom`; Jira transitions from the changelog); other events are
  recorded as ignored and unreadable bodies as quarantined. The raw payload is
  never stored, only its digest and bounded normalized fields, and the title
  and body are cleared after matching, so a replay re-matches stored fields and
  its prompt carries no event text. Rule matching is deterministic and never
  consults a model. The prompt places event text after the owner's instructions
  in a fenced untrusted block whose delimiter is stripped from the event text.
- **Events never choose what runs.** A GitHub run checks out the event's
  repository only when it equals the rule's `match.repository`; every other
  provider's rule must pin `action.repository` (`automationRuleProblem`). The
  custom envelope (`AutomationCustomEnvelopeSchema`) is fixed and strict, with no
  field for a repository, workspace, profile, tool, command, or instruction. The
  profile, tools, instructions, ref, and budget always come from the rule.
- **Triggers are narrow and opt-in.** A rule matches an exact scope (repository,
  Linear team, Jira project, or custom event name) and label or target state,
  starts disabled, ignores bot senders by default, and, when `GITHUB_APP_SLUG`
  is configured, always ignores this harness's own GitHub App. Posted comments
  do not raise label events, so the harness cannot re-trigger itself either
  way. An optional actor allowlist narrows it further; it is compared only with
  stable identifiers (GitHub login, Linear user id or email, Jira account id),
  never with a display name the actor can edit.
- **The agent is read-only unless a GitHub rule opts into coding.** Each run
  opens a fresh `network-none` workspace
  on the rule's ref (the default branch unless set) and spawns an agent whose
  proxy operations are limited by the rule contract to the read-only set, with
  the rule's budget. A pull request's head is not checked out. Its only writes
  are an optional single comment per run, edited from progress to result, with
  `@` mentions neutralized, and, for GitHub pull requests, one check run through
  the brokered `check_run_create`/`check_run_update` actions. An installation
  without the `checks` permission degrades to the comment alone. A GitHub rule
  with a `coding` action follows [Coding automations](#coding-automations)
  instead; Linear, Jira, and custom rules cannot carry one
  (`automationCodingProblem`).
- **Outbound credentials stay in the runner.** A Linear API key or Jira email
  and API token is sealed per connection under its own keyring context, is never
  returned (summaries expose only `outboundConfigured`), and is unsealed only
  inside the runner's publisher, which sends it to Linear's fixed GraphQL
  endpoint or to the connection's Jira site. It never reaches a workspace,
  agent, log, or audit payload.
- **Jira posting is pinned to a checked public address.** The Jira site is an
  owner-supplied `https` origin that refuses IP literals, ports, paths, and
  internal names. At publish time the provider HTTP client resolves it once,
  refuses private and reserved addresses, connects to the address it checked,
  and never follows redirects, so DNS rebinding cannot steer the credential to
  an internal host. Issue links are built from that site, never from a URL in
  the payload.

Residual risk: anyone who can add a label or move an issue in a watched
repository, team, or project, or who holds a custom connection's secret, can
spend that rule's budget, bounded by cooldown, per-rule and instance
concurrency, and the per-connection delivery rate; prompt injection through
event text can still shape the read-only answer that may be posted. Approvals,
coding runs outside GitHub, and Linear or Jira OAuth apps are not supported. The
executable owners are
[`apps/api/src/automations/webhook-ingress.ts`](../../apps/api/src/automations/webhook-ingress.ts),
[`apps/api/src/automations/automation-tools.ts`](../../apps/api/src/automations/automation-tools.ts),
the `apps/runner/src/automation-<provider>.ts` adapters registered in
[`apps/runner/src/automation-providers.ts`](../../apps/runner/src/automation-providers.ts),
[`apps/runner/src/automation-service.ts`](../../apps/runner/src/automation-service.ts),
[`apps/runner/src/model-provider-http.ts`](../../apps/runner/src/model-provider-http.ts),
and [`packages/contracts/src/automations-api.ts`](../../packages/contracts/src/automations-api.ts).

## Coding automations

A rule with a `coding` action (off unless `AGENT_CODING_ENABLED`, which needs
`AGENT_POLICIES_ENABLED` and `AUTOMATIONS_ENABLED`) lets a labelled issue
become a pull request. The agent may now change files and run commands, so the
boundary moves from "read-only" to "every action is decided, and only the
runner publishes":

- **Identity comes from the rule, never the payload.** The principal is the
  rule's owner, the project is the rule's `coding.projectId`, and the policy is
  the owner's global and project head, pinned on the workflow when it starts.
  Fields in the webhook body that name a principal, project, policy or base
  branch are ignored.
- **Every action goes through one gate.** The coding broker
  ([`apps/runner/src/agent-governance/action-broker.ts`](../../apps/runner/src/agent-governance/action-broker.ts))
  sits between the agent's tool calls and the workspace. Edits (including
  `files_write_batch`, decided over every path it writes), `exec_run`, and the
  brokered reads `git_status`, `git_diff`, `git_log` and `github_read` are
  described as an action and decided by the
  same evaluator the Dashboard simulation uses. The revisions the run started
  under are pinned, so a policy edit or rollback stops it, and each call
  re-checks revocation (workflow state and workspace generation), the run's
  budget and the kill switch. Only `ALLOW` runs. For an agent tool call,
  `REQUIRE_APPROVAL` fails closed with `ACTION_REQUIRES_APPROVAL`; only the
  runner's own steps can wait for an owner approval (below). A refused call
  never reaches the workspace. An agent command is a structured `argv` or a
  shell string of plain tokens. The policy command scope matches an `argv`
  element by element, so one element holding a space or quote never forges
  several tokens, and the executor receives the analyzed array itself and
  runs it with no shell ([`brokered-exec.ts`](../../apps/runner/src/agent-governance/brokered-exec.ts)).
  Any other shell string is refused as `COMMAND_UNSUPPORTED`; the broker never
  wraps a command in `sh -c`. An agent may set environment variables only from
  a closed allowlist ([`exec-env.ts`](../../packages/contracts/src/exec-env.ts)),
  which a policy's `envKeys` scope can narrow but never widen. The gate denies
  a key that changes program, loader, shell or Git start-up (`PATH`,
  `NODE_OPTIONS`, `PYTHONPATH`, `BASH_ENV`, `LD_*`, `GIT_*` and the others
  listed there) or looks like a credential as `PLATFORM_ENV_FORBIDDEN`, and a
  key outside the effective list as `ENV_NOT_ALLOWED`. Only key names enter the
  action descriptor, its fingerprint and the receipt; values go to the
  executor alone and the runner's logs redact `env`. For a shell-form
  command the names of leading `NAME=value` assignments join those keys, so a
  policy that narrows `envKeys` governs them too; without such a list the
  command analysis keeps its own safe list for them. `PYTEST_ADDOPTS`
  can change what a test run executes, which adds nothing to the repository
  code the admitted test command already runs. `GOFLAGS` is held to an
  allowlist of build-tuning flags (`-mod`, `-tags`, `-trimpath`, `-buildvcs`,
  `-count`, `-p`, `-race`, `-v`, `-run`, `-timeout` and the few others in
  `exec-env.ts`) with no quoting; anything else is refused, because several
  `go` flags (`-ldflags` with `-extld`, `-gccgoflags`, `-toolexec`,
  `-vettool`, `-overlay`, `-modfile`) let a build run a program or read
  files outside the repository. Editing a lockfile or package
  manifest is a `package_install` action, not an `edit`. `github_read` runs in
  the runner with a read-scoped GitHub App credential and serves only the
  read-only actions; the agent's executor never receives the credential.
- **Project recipes run only what the owner reviewed.** `task_recipe` and an
  agent's `exec_run` with `recipe` run one of four named recipes as a fixed
  argv template (`npm run <name>` or `make <name>`,
  [`task-recipes.ts`](../../packages/contracts/src/task-recipes.ts)). Detection
  ([`agent-governance/task-recipes.ts`](../../apps/runner/src/agent-governance/task-recipes.ts))
  reads `package.json`, `.npmrc` and `Makefile` from the checkout root without
  following links and records each candidate only as a suggestion. It reads
  only committed content: it compares each file with its blob at `HEAD` by
  object ID (so index flags such as `--skip-worktree` cannot hide an edit) and
  refuses with `CONFLICT` while one differs. An `.npmrc` that is a link, too
  large or unreadable, or that sets a key changing what a reviewed script runs
  (`script-shell`, `shell`, `node-options`, `init-module`, `globalconfig`,
  `userconfig`, `prefix`, a workspace selection, `ignore-scripts` turned off
  and the others in `npmrcChangesExecution`), offers no `package.json` recipe,
  and a pinned one stops running. The check fails closed on any key it cannot
  resolve to one setting: keys are unquoted as npm's ini parser does and
  compared case-insensitively with `_` read as `-`, and a key with an
  environment reference (npm substitutes `${VAR}` in keys, from the
  environment the recipe runs with), a key outside plain config-name
  characters, or a `[section]` header also offers no recipe. `HEAD` is the workspace clone's commit, which
  repository code an agent ran may have made, so the dialog labels it that way
  instead of presenting it as the repository's own. The approval dialog shows
  the commit and what runs: the named
  script with its `pre`/`post` hooks, or the target's Makefile rules. The owner's
  approval on the Dashboard pins the exact argv and a SHA-256 digest of
  everything detection read that steers the command: the whole `scripts`
  object (a script can call another, and npm runs `pre`/`post` scripts) with
  `.npmrc` (`script-shell`, `node-options`), or the whole `Makefile`. A
  Makefile that includes another file, or sits beside a `GNUmakefile` or
  `makefile` that `make` would read first, offers no recipe, because the
  digest would not cover what runs. Every run re-detects the digest and
  compares it with the pin read at that moment, so any change to those files,
  or a revoke, falls back to approval; the agent never supplies the argv,
  `cwd` or digest. Approval is a compare-and-set against the latest detected
  candidate, audited as `task_recipe.approved`/`task_recipe.revoked`, available
  only through the BFF session with its CSRF header, and keyed by principal and
  lower-case GitHub `owner/name`. At the gate the recipe step comes after
  platform inspection, hard denies, the repository scope and mandatory
  approval, and an approved recipe skips only the command list: the class
  rule still applies after it, so a project or global rule that makes `test`
  need approval or the advisor keeps that verdict. Approving a recipe trusts
  the repository's scripts as they stand: the recipe still runs
  repository-controlled code in the same constrained executor as any command.
  The digest does not cover the files those scripts call (sources, test
  configs, `node_modules`), so an agent that can edit them changes what an
  approved recipe runs; pair recipes with a policy path scope that keeps
  agents out of those files.
- **A project offers a recipe only while the owner approves it.** Project
  defaults may list task recipes for preset agents, each pinned to the digest
  of the owner's approval; the Dashboard save, the spawn admission and every
  run re-check that pin, so a revoked or re-approved recipe fails closed at
  admission (`RECIPE_APPROVAL_REQUIRED`) and needs approval at run time. A
  caller may name only a recipe the project lists for the workspace
  repository; a run admitted with project recipes runs no other recipe
  without asking. Project recipes only restrict the owner's approvals and
  never grant one; a repository the project lists none for keeps the
  approvals alone. Pins are principal-scoped, so another principal's approval
  never counts and another principal's project is `NOT_FOUND`. The list
  lives in the project defaults document, written only through the BFF
  session with its CSRF header, and its digests are never returned over MCP.
- **The agent never publishes.** It stays on `network-none` with no Git or
  GitHub credential and is told not to commit. After it ends, the runner runs
  the rule's verify command (argv only, no shell), and only if it passes does
  the runner re-check the changed paths, commit, push a create-only
  `agent/<issue>-<id>` branch, and open a pull request against the rule's
  explicit base. It never merges, deploys, or pushes to an existing branch.
  When verification fails, nothing is committed and the staged diff is kept as
  a workspace artifact.
- **The runner trusts only what it reads itself.** The agent and the verify
  command run arbitrary code in the checkout, including its Git configuration,
  replace refs and grafts. The runner therefore never asks the worker's tools.
  Its own reads of HEAD and the changed paths run in a fresh, network-less,
  read-only helper container. Each read uses an allowlisted subcommand, an
  explicit Git directory and work tree, a clean environment, and `-c`
  overrides, so a checkout's `core.worktree`, `diff.relative`,
  `core.useReplaceRefs`, grafts, hooks, fsmonitor and pager cannot reshape it
  ([`apps/runner/src/agent-governance/coding-git.ts`](../../apps/runner/src/agent-governance/coding-git.ts)).
  It refuses to stage unless HEAD is still the base (`HEAD_MOVED`), gates
  every changed path in bounded chunks, and refuses a listing it could not
  read completely (`PATHS_UNVERIFIABLE`). These checkout reads are defence in
  depth. The authoritative check runs on the transfer clone that the push
  sends from: the runner copies the checkout through the pack protocol (no
  shared object files or alternates), then the transfer helper reads the raw
  commit object and the paths it changes there, with replace objects and
  grafts off. The commit must have exactly one parent, the base. Its author and
  committer must be the runner's identity, and its message must be exactly the
  runner's message, which carries this run's `Cloud-Harness-Workflow`
  trailer (the worker commits with hooks off, so nothing may append to it). Every path it changes is gated again, and the listing must be
  complete. On a refusal (`COMMIT_UNVERIFIED`, `PATHS_UNVERIFIABLE` or
  `ACTION_DENIED:PATH_OUT_OF_SCOPE`) the clone is discarded and nothing is
  pushed ([`worker/git-transfer-helper.sh`](../../worker/git-transfer-helper.sh),
  [`test/integration/coding-publish.docker.test.ts`](../../test/integration/coding-publish.docker.test.ts)).
  When the transfer helper fails to stage or read the copy three attempts in a
  row, the run stops as `COMMIT_UNVERIFIED` instead of retrying until it times
  out; failures around the helper, such as a credential or the remote probe,
  are not counted. A branch that already holds another commit is never
  overwritten, and the run stops as `BRANCH_EXISTS`. The
  helper also overrides the settings through which a checkout's configuration
  would make Git run a command (hooks, fsmonitor, the alternate refs command).
  It does not serialise transfers, but the staged clone is mounted only into
  the helpers for this push, and read-only while it is inspected, so another
  transfer for the same workspace, such as an owner's concurrent `git_fetch`,
  cannot change it between the check and the push. The runner commits
  first and reads HEAD afterwards, so a process the agent left running could
  still substitute a commit in between. That commit would have to match all
  of the above, including the runner's message and identity, and only paths
  the policy allows can be published through it.
  The push names that commit by its id, never `HEAD`. A first attempt refuses
  a branch that already exists (`BRANCH_EXISTS`) instead of adopting it; only
  a replay of the run's own recorded commit step may reuse its branch. An
  existing pull request is adopted only when it comes from the same
  repository, the run's branch and the rule's base.
- **Concurrency is decided at admission.** The policy's `maxConcurrentRuns`
  counts the owner's coding runs in progress; a run over the limit waits in
  `STARTING` until a slot frees or the start window expires, rather than being
  admitted and stopped later.
- **Effects are recorded before they happen.** Each step writes a receipt in
  `coding_actions` (intent, dispatched, then applied, rejected, unknown or
  blocked) under an idempotency key, so a redelivery, a restart or a crash
  replays the step instead of repeating it. An answer lost after the effect is
  reconciled by reading the remote branch or pull request list; when GitHub
  cannot be read, the step stops as `EFFECT_UNKNOWN` and is never retried
  blindly. Receipts have no foreign key, so they stay readable after the
  workspace closes, and each one is joined to the agent's trace by an `action`
  span. A receipt stores the action's argv and paths as decided, unredacted,
  and the owner's Dashboard run page shows them; a verify command or path
  should therefore never carry a secret.
- **An approval lifts one held runner step, once.** With
  `AGENT_APPROVALS_ENABLED`, a runner step (verify, path checks, commit, push,
  opening the pull request) that the gate answers with `REQUIRE_APPROVAL`
  pauses the run as `WAITING_FOR_HUMAN` instead of failing it. The agent has
  already ended, the workspace is kept and its lease renewed for the wait, and
  the change is snapshotted as a diff artifact. One PENDING approval records
  the exact descriptor, its digest, the gate decision with the advisor's
  Decision Plane id, the policy revisions and the run's pause counter. Only the
  owning principal can decide it, through the Dashboard's Origin- and
  CSRF-checked route, and the decision must name the digest it was shown;
  exactly one approve or deny moves it out of PENDING. A changed digest or a
  later pause refuses the decision as `APPROVAL_STALE`. A workspace that is gone
  or was recreated ends the wait at once: the decision or the next sweeper pass
  expires the approval and fails the run as `APPROVAL_STALE`, notified and
  audited. Past its deadline (the smallest of `AGENT_APPROVAL_TTL_MINUTES`, the
  policy's approval TTL and the workspace lease, which must be readable: a run
  whose lease and hard deadline cannot be read does not wait, and retries the
  step instead) the approval expires and the run fails. On approval the run
  resumes and the step runs under a fresh idempotency key
  (`automation:<workflow>:resume:<approval>`), so a restart replays it at most
  once. The gate decides the step again when it runs: the approval lifts only
  `REQUIRE_APPROVAL`, only for the held step itself (its own step key) with
  that exact digest, and only while approvals are enabled, never a `DENY` such
  as a hard deny added since. It becomes CONSUMED when the step is admitted,
  also when the re-gate no longer required it; a replay of that same step
  after a restart may still use it, no other step can. The one exception is
  the push's repeat of a commit path check: the push gates the commit's paths
  again chunk by chunk and cannot wait, so the approval of the commit's check
  of a chunk covers the push's check of the same chunk with the identical
  digest in the same run.
- **An approval covers the change the owner reviewed, not just the action.**
  The pause binds the complete change: the SHA-256 of Git's raw listing of it,
  with the mode and full object id of every changed path, read by the runner's
  own inspection of the checkout (the staged working tree before the commit,
  the recorded commit against the base from the push on). An object id names
  a file's whole content, so the binding covers a change of any size, and a
  listing cut short at the inspection's output cap binds nothing: the run does
  not wait. The diff artifact only shows the change and is cut short at 1 MiB,
  which it then says; the listing is read before it, so a change made in
  between makes the approval stale instead of binding content the owner was
  not shown. Until the approved step is dispatched, every resumed pass
  recomputes the binding and compares it; an approved commit is compared once
  more on every attempt right after it stages the working tree and before it
  commits, as long as HEAD is still the base, so a retried attempt (for
  example after a failed branch checkout) is covered too. Anything that changed
  the checkout or the commit while the run waited or after the approval fails
  the run as `APPROVAL_STALE` before the step acts (nothing is committed,
  pushed or opened), and an unused approval is retired as EXPIRED with an
  `agent.approval.stale` audit entry. The commit itself, made or adopted from
  an earlier attempt, is compared as well before it is recorded, so content
  that a `pre_commit` lifecycle hook or a process still running in the
  executor staged after the last check of the working tree fails the run
  before anything is pushed (the commit stays local). The push and the pull
  request then name that commit by its id, so no window remains between the
  check and what is published. The bound diff artifact is shown cut short
  above 1 MiB with its line counts omitted; the file count and the binding
  always cover the whole change.
  Neither Jev nor any advisor answer can grant an approval; the advisor can
  only escalate. With the flag off, a held step fails as
  `ACTION_DENIED:APPROVALS_DISABLED` and the sweeper fails runs still waiting.
  Waiting time does not count against the run-time budget, and a waiting run
  still holds its concurrency slot and workspace
  ([`apps/runner/src/agent-governance/approval-service.ts`](../../apps/runner/src/agent-governance/approval-service.ts),
  [`test/integration/hitl-approval-resume.test.ts`](../../test/integration/hitl-approval-resume.test.ts)).
- **A held agent tool call asks once and parks the agent.** With
  `AGENT_APPROVALS_ENABLED`, a preset agent's tool call that the gate answers
  with `REQUIRE_APPROVAL` is refused with one PENDING agent approval and the
  `wait_for_approval` hint, unless a task recipe or package plan is the owner's
  way to allow it. The approval binds the agent's session lineage and
  `sha256(gate fingerprint ":" effect payload hash)`, so it covers exactly one
  described action with one exact payload; an approved match is consumed once,
  and a payload that no longer matches revokes it and refuses the call as
  `APPROVAL_STALE`. The gate decides the call again every time, and an approval
  never lifts a `DENY`. A top-level agent then parks: its model lease is
  revoked and its container removed, while the workspace stays alive until the
  approval's deadline. An approve starts one continuation on the same governed
  run with the parked agent's remaining budget; a deny, expiry, cancel or lost
  workspace fails it. `AGENT_APPROVAL_PARK_ENABLED=false` keeps the refusal and
  the approval but never parks
  ([ADR 0013](../adr/0013-agent-approval-park-and-resume.md),
  [`apps/runner/src/agent-governance/agent-park.ts`](../../apps/runner/src/agent-governance/agent-park.ts)).
- **Held file edits wait in a review bundle.** A file write or patch of a
  preset agent's interactive run that does not ship and that the gate holds
  for approval is staged in
  the runner's state database instead of asked for per call, and the agent
  continues. The staged bytes never reach the executor or the checkout before
  the owner approves. A `DENY`, a command and every other operation are never
  staged, and a ship or remediation run never stages. When the agent
  succeeds, the run waits on one bundle approval whose digest binds every
  entry's path, base hash, content hash, and the gate's input fingerprint and
  reason code for that entry. The fingerprint covers the entry's descriptor
  (action class, repository, path), not the policy revision. Only the Dashboard decides it, and no agent call
  can lift it. Approve checks that approvals are on and the workspace
  generation is unchanged, re-checks the digest, re-runs the live gate per
  entry (an `ALLOW` permits it; a hold is lifted only for the bound
  fingerprint and reason code) and checks each
  file is still at its base, then spends the approval once and writes exactly
  those bytes in one atomic batch; any drift writes nothing
  (`APPROVAL_STALE`). Files the bundle creates are written `createOnly`, so a
  file that appears at such a path before the write refuses the batch. Apply
  trusts that fence only when the executor echoes `createOnly: true` for each
  created entry; an executor older than the flag ignores it, and the run then
  fails closed as `APPROVAL_STALE` (audited `CREATE_ONLY_UNVERIFIED`) before
  anything is committed, although its write has landed. Deny discards the entries. The owner sees paths, line
  counts and, in the owner-only approval detail, one bounded line diff per
  entry: the runner redacts credential-shaped text in the whole diff before
  cutting it at a line boundary, never previews a credential-like path, and
  withholds a diff that is binary, whose base or staged text holds a
  private key anywhere (a PEM, OpenSSH, PGP or RFC 4716 marker line, a
  PuTTY key file header, a base64-encoded PEM or PuTTY key under any field name, or a JWK with a private `d`
  member), has no kept base, or exceeds the bundle's preview budget. A bare
  base64 key body with no marker or encoding prefix cannot be recognised, so
  such a file is previewed like any other
  ([`bundle-diff-preview.ts`](../../apps/runner/src/agent-governance/bundle-diff-preview.ts)).
  The Dashboard renders it as text from its in-memory query cache, never
  browser storage. `AGENT_APPROVAL_DEFER_ENABLED=false` returns to per-call approvals
  ([ADR 0014](../adr/0014-review-bundles-defer-to-finalize.md),
  [`apps/runner/src/agent-governance/deferred-bundle.ts`](../../apps/runner/src/agent-governance/deferred-bundle.ts)).
- **Only the Dashboard decides.** The approval feed projects privilege grants,
  package plans, agent action approvals, owner-activation requests for
  MCP-created rules, recipes and model profiles, and broken authorizations into
  one principal-scoped list read at request time; items carry ids, kinds,
  states, digests and bounded server-written text, never command text, diffs,
  environment values or tokens. Only the owner's read of one agent action adds
  a detail: the command's argv with secret flags, URL credentials and
  token-shaped values redacted (at most 32 tokens of 200 characters), at most
  50 paths, the payload hash and line counts of a held edit, never its
  content. Lists and events never carry it. A decision goes only through the BFF's
  session-, Origin- and CSRF-checked `/api/v1/approvals` routes to the runner's
  internal channel, and must name the digest the owner was shown. No MCP tool
  or agent can decide; `operation_wait` and the
  `cloudharness.approval.*` events only observe
  ([`apps/runner/src/approval-feed/`](../../apps/runner/src/approval-feed),
  [`apps/api/src/dashboard-approvals-router.ts`](../../apps/api/src/dashboard-approvals-router.ts)).
- **Approve & Remember writes the narrowest rule, confirmed.** Only an agent
  action approval held by a project mandatory approval, a project rule that
  requires approval, or a missing task-recipe pin can become a rule; a `DENY`,
  a global mandatory approval, a platform rule, a hard deny and an advisor
  escalation never can. The runner recomputes the change from the stored
  approval, never from the request. Its preview lists the policy change and the
  weakenings, and the decision must carry the preview's `expectedVersion` and
  `weakeningDigest`: a moved policy head is `CONFLICT` and a changed weakening
  list is `CONFIRMATION_REQUIRED`. The rule and the approval's decision are
  written in one savepoint, so either both land or neither does. The requesting
  run's pinned policy revision then moves to the remembered revision by a
  compare-and-set that applies only when the run still pins exactly the heads
  the change was computed from, for that agent generation, workspace and
  project; any other policy edit still stops a pinned run as `POLICY_STALE`.
  The same savepoint marks the approval `CONSUMED`, so it never lifts a later
  call, and approval listeners run only after the outermost commit. A workflow
  approval is never rememberable (`REMEMBER_NOT_ALLOWED`), and an `APPROVED`
  agent approval lifts a call only before its `expires_at`
  ([`apps/runner/src/approval-feed/approval-remember.ts`](../../apps/runner/src/approval-feed/approval-remember.ts),
  [`apps/runner/test/approve-and-remember.test.ts`](../../apps/runner/test/approve-and-remember.test.ts)).
- **Installs are lockfile-only and separate.** With
  `AGENT_CODING_PACKAGE_INSTALL_ENABLED`, a checkout's npm lockfile is admitted
  only if every entry is a registry tarball with a sha512 integrity from an
  allowed registry, and each package is a `package_install` action the policy
  must allow outright. A package that would need advisor clearance is refused,
  not cleared in bulk. One install receipt describes the lockfile with its
  package count and digest. `npm ci --ignore-scripts` runs once before the agent starts in a
  one-shot `dependency-access` container that mounts only the checkout and
  receives no secrets, Docker socket, tools or caches
  ([`apps/runner/src/agent-governance/install-executor.ts`](../../apps/runner/src/agent-governance/install-executor.ts)).
  The workspace and the agent stay on `network-none`.
- **Owner-only workspace files are read as the workspace user.** The workspace
  tools write files owner-only as the executor user (UID 10001), so a runner
  that is neither root nor that user cannot open them. Recipe detection and
  `artifacts_snapshot` then read such a file through a one-shot helper that
  runs as UID 10001 with `--network none`, `--read-only`, `--cap-drop ALL` and
  `no-new-privileges`, mounts only that checkout read-only and a private stage
  beside it, and applies the runner's own checks: no link is followed, only a
  regular file within the size cap, the resolved path stays inside the
  checkout, and the opened inode is the one the path names. A file neither can
  read is `FORBIDDEN`, never `NOT_FOUND`. The `files_write` mode is unchanged
  ([`apps/runner/src/executor-file-reader.ts`](../../apps/runner/src/executor-file-reader.ts),
  [`test/integration/executor-file-reader.docker.test.ts`](../../test/integration/executor-file-reader.docker.test.ts)).

Residual risk: within what the policy allows, the agent can write any content
to allowed paths, and the verify command runs that content inside the executor.
A reviewer must read the pull request before merging; the executor isolation,
not the gate, contains what the code does when it runs. Evidence is
[`test/integration/coding-issue-to-pr.test.ts`](../../test/integration/coding-issue-to-pr.test.ts)
and
[`test/integration/install-executor.docker.test.ts`](../../test/integration/install-executor.docker.test.ts).
