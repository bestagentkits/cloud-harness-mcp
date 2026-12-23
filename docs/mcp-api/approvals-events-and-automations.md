# Approvals, events and automations

Part of the [MCP usage and tool semantics](../mcp-api.md).

## Owner approvals and waits

Every decision that waits on the owner appears in one principal-scoped
approval feed: privilege grants, package plans, agent action approvals,
owner-activation requests (a model profile, automation rule or task recipe an
MCP client saved disabled), and broken authorizations to reconnect. The feed is
read from each source at request time; nothing is mirrored. Item ids, kinds
and states are owned by
[`packages/contracts/src/approvals-api.ts`](../../packages/contracts/src/approvals-api.ts).

- **Only the owner decides, on the Dashboard.** No MCP tool approves or denies
  an item, and an agent cannot either. A decision goes through the Dashboard's
  session-bound BFF and names the digest the owner was shown; a changed digest
  is `APPROVAL_STALE`. Activation and reauthorization items are settled by
  enabling or reconnecting their subject on its settings page, which marks
  them `RESOLVED`. States are `PENDING`, then `APPROVED`, `DENIED`,
  `EXPIRED`, `CONSUMED` (an approval whose single use was spent) or
  `RESOLVED`.
- **A refused agent tool call says what to do instead.** When the broker
  refuses a preset agent's tool call, the refusal carries `alternativeHint`
  (`AlternativeHintSchema` in
  [`packages/contracts/src/coding-actions.ts`](../../packages/contracts/src/coding-actions.ts)):
  `use_argv` (run plain tokens on `exec_run`), `use_recipe`,
  `use_package_plan` (`packages_plan`), `request_privilege`,
  `wait_for_approval` (with the `approvalId` and `/dashboard/approvals`), or
  `not_available`. The server picks the code from the gate's reason code; the
  summary is fixed text that never echoes the call, and a `DENY` is always
  `not_available`.
- **A held call parks the agent.** With `AGENT_APPROVALS_ENABLED`, a call the
  policy holds for approval opens one PENDING agent approval (an identical call
  reuses it while it is pending). A top-level agent then parks: `agent_status`
  reports `WAITING_FOR_HUMAN` with `pendingApprovalId`, and its container and
  model lease are released while the workspace stays. An approve starts one
  continuation that retries the held call; the parked agent then reports
  `CONTINUED` with `continuedBy` naming the continuation. A deny, expiry or
  stale payload ends it `FAILED` with `terminalReasonCode` `APPROVAL_DENIED`,
  `APPROVAL_EXPIRED` or `APPROVAL_STALE`. Sub-agents, agents without a recorded
  session, agents with too little time left, and every agent while
  `AGENT_APPROVAL_PARK_ENABLED=false` are not parked: they get the refusal and
  retry the identical call once the owner decided
  ([ADR 0013](../adr/0013-agent-approval-park-and-resume.md)).
- **A held file edit is deferred instead.** While `AGENT_APPROVALS_ENABLED`
  and `AGENT_APPROVAL_DEFER_ENABLED` are on, a `files_write`,
  `files_write_batch` or `files_apply_patch` call of a preset agent that does
  not ship (no `ship` or `remediate`; those park per call as above) and that the
  policy holds for approval is staged for a review bundle and refused with
  `ACTION_DEFERRED` (`data.deferred: true`, the staged `entries` with their
  content hashes, and `bundleEntryCount`). Nothing is written to the checkout
  and the agent is not parked; it continues and does not see the edit on disk.
  A conflicting `expectedSha256` or an ambiguous patch against what the agent
  already staged, or another call staging the same path at the same time,
  returns `CONFLICT`. When the agent succeeds, its interactive
  run waits as `WAITING_FOR_HUMAN` for one bundle approval, decided only on the
  Dashboard. Approve applies the staged bytes once; deny, expiry or drift fail
  the run with `APPROVAL_DENIED`, `APPROVAL_EXPIRED` or `APPROVAL_STALE`, and
  approvals turned off before the apply with `APPROVALS_DISABLED`. A bundle
  the runner could not ask for fails it with `BUNDLE_REQUEST_FAILED`; one
  that could not be written fails it with `BUNDLE_APPLY_FAILED`, or with
  `EFFECT_UNKNOWN` when the last attempt's write may or may not have landed
  ([ADR 0014](../adr/0014-review-bundles-defer-to-finalize.md)).
- **`operation_wait` names exactly one target.** `operationId` waits for an
  operation to finish, `approvalId` waits until the approval leaves `PENDING`,
  and `agentId` waits until the agent is terminal or parked on an approval,
  following continuations (`followed` lists the agents it passed through, and
  `agentId` in the result is the one it ended on). A parked agent returns
  `ok: true` with `status: "WAITING_FOR_HUMAN"`, `terminal: false`, the
  `approvalId` and the Dashboard link; wait on that approval next, then on the
  agent again. A wait that runs out returns `TIMEOUT` with the latest view and
  a remediation to wait again; it never retries the action. `missionId` is
  accepted by the schema and answered `NOT_SUPPORTED`. `operation_wait` only
  observes: it never decides, extends or cancels anything.
- **Events replace polling.** Subscribe to `cloudharness.approval.requested`
  and `cloudharness.approval.decided` ([MCP Events](#mcp-events-webhook-delivery))
  instead of polling the feed.

Tests:
[`apps/runner/test/approval-feed.test.ts`](../../apps/runner/test/approval-feed.test.ts),
[`apps/runner/test/agent-approval-park.test.ts`](../../apps/runner/test/agent-approval-park.test.ts)
and
[`apps/api/test/dashboard-approvals-router.test.ts`](../../apps/api/test/dashboard-approvals-router.test.ts).

## MCP Events (webhook delivery)

The remote Streamable HTTP API (`/mcp`, `/mcp/workspaces/<workspaceId>`, and
the managed API-key lane) advertises `capabilities.events` in
`server/discover` and serves `events/list`, `events/subscribe`, and
`events/unsubscribe` from the MCP Events design sketch at protocol revision
`2026-07-28`. It exists so a client such as ChatGPT can learn that a durable
task or managed agent finished without polling. It is a protocol surface beside
the tools, not a tool: `tools/list` is unchanged, and local stdio and local
HTTP backends, like `/mcp-gateway`, do not advertise it.

Decisions that are easy to misread:

- **Webhook mode only.** Only `delivery.mode: "webhook"` is accepted, because
  that is the mode ChatGPT supports; any other mode is refused as unsupported.
  The event-specific JSON-RPC error codes follow the sketch revision ChatGPT
  implements (`-32011`…`-32015`). They live in one constant,
  `MCP_EVENTS_ERROR_CODES`, so a protocol renumbering is a single change.
- **Terminal-state events.** `cloudharness.task.completed`,
  `cloudharness.task.failed`, `cloudharness.agent.settled`,
  `cloudharness.agent.failed`, and the webhook-automation pair
  `cloudharness.automation.completed` / `cloudharness.automation.failed`
  ([security model](../security/events-and-automations.md#webhook-automation-ingress)). Their
  filter arguments, payload schemas, and the
  status sets each one covers are owned by `MCP_EVENT_DEFINITIONS` and are
  returned verbatim by `events/list`. A task event fires once, on the task's
  first transition into a terminal status, including a task the runner marks
  `RUNNER_RESTARTED` after a restart. `agent.settled` means the agent reached
  its terminal `SUCCEEDED` record and released its runtime; a turn ending is
  never settlement. An automation event is recorded in the same transaction as
  the workflow's terminal transition, so a completed event can precede the
  optional GitHub comment. A coding automation completes only once its pull
  request is open; a refused, unverified or unreadable step fails it with its
  code (for example `ACTION_DENIED:<reason>`, `CODING_VERIFY_FAILED` or
  `EFFECT_UNKNOWN`), and the run page lists every action receipt.
- **Notification event.** `cloudharness.notification.created` fires when a
  notification enters the principal's inbox (see
  [notification inbox](#notification-inbox)), with an optional `kind` filter.
  Its payload is the notification id, kind, subject type and id, a bounded,
  redacted title, a relative Dashboard link, the optional related `links`
  described under [notification inbox](#notification-inbox), and the creation
  time. It is
  feature-flagged: it fires only while the operator sets
  `NOTIFICATIONS_ENABLED=true` and the principal's MCP Events preference for
  that kind is on. Turning the flag off (the rollback) stops new events;
  existing subscriptions stay listed and simply receive nothing.
- **Approval events.** `cloudharness.approval.requested` fires when a
  decision starts waiting on the owner (a privilege grant, a package plan, an
  agent action, an activation request or a broken authorization), and
  `cloudharness.approval.decided` fires once when it leaves `PENDING`
  (`APPROVED`, `DENIED`, `EXPIRED`, `CONSUMED`, or `RESOLVED`). Both take
  optional `kind` and `workspaceId` filters and carry the approval id, kind,
  subject type and id, workspace id, a relative Dashboard link, the state and
  the time. They are recorded with the transition, so a subscriber can stop
  polling and call `operation_wait({approvalId})` or `agent_status` after the
  event; see [Owner approvals and waits](#owner-approvals-and-waits).
- **Payloads only grow.** An event payload may gain optional fields in a later
  release without a new event name, so a consumer must ignore fields it does
  not know rather than reject the payload. The optional `links` object of
  `cloudharness.notification.created` is such an addition.
- **Payloads are notifications, not results.** They carry identifiers, status,
  exit or error codes, and timestamps only, never command text, output,
  prompts, or messages. Read the result with `tasks_status` or `agent_status`
  after the event arrives, or, for an automation whose workspace is already
  closed, on the Dashboard Automations run page.
- **Owner scoping.** Subscriptions belong to the authenticated principal, and
  a `workspaceId`, `taskId`, or `agentId` filter must name something that
  principal owns. Automation `ruleId` and `workflowId` filters are not
  existence-checked; they only narrow the principal's own events. An unauthenticated request is refused before reaching the
  runner. Events fan out only to the owner's matching, unexpired
  subscriptions.
- **Subscriptions are leases.** A subscription is identified by principal,
  callback URL, event name, and canonical arguments, so re-subscribing is an
  idempotent refresh that extends it and returns its current
  `deliveryStatus`. Grants are finite even for `ttlMs: null`; the client
  refreshes before `refreshBefore`. Re-subscribing with a different secret
  rotates it, and deliveries carry both signatures for a short grace window.
  `events/unsubscribe` is idempotent and always returns an empty result. The
  per-principal active quota, the cap on retained (including revoked and
  expired) rows, and the TTL bounds are owned by `MCP_EVENTS_LIMITS`; either
  limit answers `-32013`.
- **No replay.** Events are recorded only for subscriptions that exist when the
  transition commits. `cursor` is always `null`, and a requested `cursor` or
  `maxAgeMs` is accepted but ignored.
- **At-least-once delivery.** The body is
  `{eventId, name, timestamp, data, cursor: null}`, signed per
  [Standard Webhooks](https://www.standardwebhooks.com/) with `webhook-id`
  (equal to `eventId`), `webhook-timestamp`, and `webhook-signature`
  (`v1,<base64>`, space-separated during a secret rotation), plus
  `X-MCP-Subscription-Id`. A retry re-sends the same `webhook-id` and body, so
  receivers must deduplicate on it. `410` and `413` responses stop retries for
  that delivery; other failures are retried within a bounded window owned by
  [`apps/runner/src/mcp-event-service.ts`](../../apps/runner/src/mcp-event-service.ts)
  and then abandoned.
- **Callback verification.** Before the first subscription for a
  principal and callback URL, the API posts a signed
  `{"type":"verification","challenge":...}` request and requires a `2xx`
  JSON response echoing the same `challenge`; a pass is reused for a bounded
  period. Callback URL rules are in the
  [security model](../security/events-and-automations.md#mcp-events-webhook-egress).
- **Stopping delivery.** Subscriptions created over a managed API key stop
  when that key is revoked or expires. OAuth-lane subscriptions lapse at their
  TTL unless the client refreshes them. The dashboard lists and revokes the
  owner's subscriptions (`/dashboard/api/v1/event-subscriptions`, newest
  first, with `truncated` set when the bounded page omits older rows) but
  never creates one, and a client that re-subscribes reactivates a revoked
  subscription; to stop a client permanently, revoke its credential.

Executable owners:
[`packages/contracts/src/events-api.ts`](../../packages/contracts/src/events-api.ts),
[`apps/api/src/events/`](../../apps/api/src/events),
[`apps/runner/src/mcp-event-service.ts`](../../apps/runner/src/mcp-event-service.ts),
[`apps/runner/src/event-outbox.ts`](../../apps/runner/src/event-outbox.ts), and
[`test/integration/mcp-events-http.test.ts`](../../test/integration/mcp-events-http.test.ts).
These tests use a mock callback receiver; they are not evidence of a live
ChatGPT subscription (see
[operations](../operations.md#mcp-events-deployment-verification)).

### Notification inbox

When the operator sets `NOTIFICATIONS_ENABLED=true`, terminal automation runs
and terminal top-level agents (not child agents, and not agents an automation
started, which notify through their workflow) each write one notification to
the owner's inbox in the same savepoint as the transition. With
`AGENT_APPROVALS_ENABLED=true`, a coding run that starts waiting for an owner
approval writes `workflow.waiting_for_human`, and the approval's decision or
expiry writes `approval.decided`. A notification is deduplicated per principal, subject, and
transition, so a replayed transition never notifies twice.

The `link` of an automation notification is always its Dashboard run page. An
automation's terminal notification may add a `links` object with only the
entries the run has: `source`, the issue or pull request page that started it;
`trace`, the Dashboard page of its agent's trace; and `pullRequest`, the pull
request a coding run opened. `source` is linked only for GitHub, Linear and
Jira, whose normalizers pin the URL's host; a custom webhook's URL is never
linked. `pullRequest` is linked only when the URL the runner received from
GitHub is exactly that number's page in the rule's repository. Every external
link must be a canonical `https` URL with no user info, query or fragment, so a
link never carries a credential or points at a host the sender chose; the
field is absent when there is nothing to add.

The inbox copy is
always recorded; the owner chooses per kind whether it is also delivered as the
`cloudharness.notification.created` MCP event and whether the GitHub column
mirrors the automation's own result comment. The harness adds no new egress:
the MCP Events channel rides the existing webhook delivery, and the GitHub
column reports the state of the comment the automation already posts.

Each channel keeps its own delivery state (`PENDING`, `CLAIMED`, `DELIVERED`,
`FAILED`, `REVOKED`) and last error class, visible on the Dashboard Inbox.
Delivery is leased and compare-and-set, so a restarted runner or a second
dispatcher delivers once; retries back off up to a bounded attempt count, and
a lease lost to a stopped dispatcher counts as a failed attempt (`lease_lost`)
with the same backoff and cap; and turning a channel off stops its pending
deliveries, including the not yet sent webhook deliveries of the
`cloudharness.notification.created` event. A delivery still open after twice
the retention window is failed as `expired` and purged. Mark-all requires the
`readThrough` insertion watermark of an inbox list, so a notification written
after the owner loaded the inbox stays unread whatever its transition time.
Notification work never
relaunches an agent or repeats a transition. The inbox is read and marked only
by its owner, through the Dashboard (`/dashboard/api/v1/inbox`,
`/dashboard/api/v1/notification-preferences`); there is no MCP tool for it.

Executable owners:
[`packages/contracts/src/notifications-api.ts`](../../packages/contracts/src/notifications-api.ts),
[`apps/runner/src/notifications/`](../../apps/runner/src/notifications),
[`apps/api/src/dashboard-inbox-router.ts`](../../apps/api/src/dashboard-inbox-router.ts),
and the failure-injection suite
[`test/integration/notifications-failure-injection.test.ts`](../../test/integration/notifications-failure-injection.test.ts).

## Automation management tools

The remote Streamable HTTP endpoints (`/mcp`, `/mcp/workspaces/<workspaceId>`,
and the managed API-key lane) list six tools beside the workspace tools for
owner management of [webhook automations](../security/events-and-automations.md#webhook-automation-ingress):
`automation_rules_list`, `automation_rule_create`, `automation_rule_disable`,
`automation_runs_list`, `automation_run_get`, and `automation_run_cancel`. Local
stdio and local HTTP backends do not list them. Their names, inputs,
annotations, and required scopes are owned by `AUTOMATION_TOOL_SPECS` in
[`packages/contracts/src/automation-tool-schemas.ts`](../../packages/contracts/src/automation-tool-schemas.ts);
the result shaping and error mapping by
[`apps/api/src/automations/automation-tools.ts`](../../apps/api/src/automations/automation-tools.ts).

Decisions that are easy to misread:

- **One channel operation per tool, never ingest.** Each tool calls exactly one
  owner-scoped operation of the runner's automations channel with the session
  principal; no input names an owner, and `webhook_ingest` is not reachable.
  The public webhook ingress, in turn, never reaches these operations.
- **Scopes come from the session.** Read tools need `workspace:read` and
  mutating tools `workspace:write`, checked against the authenticated
  session's scopes before the runner is called; a missing scope is `FORBIDDEN`.
  Every current authentication lane grants both (`apps/api/src/auth.ts`), so
  the check matters for any narrower credential added later. Another
  principal's rule or run is `NOT_FOUND`.
- **Created rules are disabled.** `automation_rule_create` always saves the rule
  disabled whatever the input, so a model can draft a rule but only the owner,
  on the Dashboard, can let deliveries start runs. There is no MCP tool to
  enable a rule, delete one, or touch connections, secrets, or outbound
  credentials.
- **Disable is generation-fenced.** `automation_rule_disable` needs the
  `expectedGeneration` from `automation_rules_list`; a moved generation is
  `CONFLICT`, and disabling an already disabled rule still bumps it. Queued runs
  of the rule are cancelled before they start.
- **Run states.** A run moves `QUEUED` → `STARTING` → `RUNNING` and ends
  `COMPLETED`, `FAILED`, `CANCELLED`, or `EXPIRED`. A coding run can also wait
  in `WAITING_FOR_HUMAN` while a step its execution policy holds waits for the
  owner's decision on the Dashboard; approving returns it to `RUNNING`, and a
  denial, an expiry, or a lost workspace fails it. No tool decides an approval.
  The state set is owned by `AutomationWorkflowStateSchema` in
  [`packages/contracts/src/automations-api.ts`](../../packages/contracts/src/automations-api.ts).
- **Cancel is idempotent.** Cancelling a finished run returns it unchanged. A
  queued, starting, running, or waiting run can be cancelled; cancelling a
  waiting run expires its approval. A running run's cancellation is published
  to its source like any other end.
- **Off means `UNAVAILABLE`.** With `AUTOMATIONS_ENABLED` off the tools stay
  listed and answer `UNAVAILABLE`, so a client's tool list does not change with
  the flag.
- **Bounded lists.** List results stop at the requested limit or the serialized
  size bound in `AUTOMATION_TOOL_LIMITS` and set `truncated` when items were
  dropped. `automation_run_get` returns the agent answer as bounded, untrusted
  model output.

Tests:
[`apps/api/test/mcp-automation-tools.test.ts`](../../apps/api/test/mcp-automation-tools.test.ts)
and
[`packages/contracts/test/automation-tool-contract.test.ts`](../../packages/contracts/test/automation-tool-contract.test.ts).
