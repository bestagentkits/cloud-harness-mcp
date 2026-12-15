---
title: Automations
description: Start a budgeted agent run when a GitHub, Linear, Jira, or custom webhook reports a label or state change, read-only by default or, for GitHub coding rules, ending in a pull request.
---

# Automations

`/dashboard/automations` turns a webhook event into an agent run. When a label you
chose is added, or an issue moves to a state you chose, Cloud Harness opens a fresh
workspace on a repository you named, runs one coding agent with your instructions and
budget, stores its answer, and can post that answer back to the source. Typical uses are
triage and a first analysis of a bug report against the code.

Four providers are supported:

| Provider | Triggers | Repository the agent reads | Can post back |
| --- | --- | --- | --- |
| GitHub | A label added to an issue or pull request | The repository the event came from, which must equal the rule's repository | A progress comment, plus a check run on pull requests |
| Linear | A label added to an issue, or an issue moved to a workflow state | The repository pinned on the rule | One comment, with the connection's API key |
| Jira | A label added to an issue, or an issue moved to a status | The repository pinned on the rule | One comment, with the connection's email and API token |
| Custom | A signed event from your own system, optionally with a label | The repository pinned on the rule | No |

The agent reads the repository's default branch, or the ref the rule names. It does not
check out a pull request's changes, so it can comment on a pull request's description
but not review its diff.

Automations are off unless the operator sets `AUTOMATIONS_ENABLED=true` for both the
API and the runner. While they are off the page says so and nothing can be created.

## How a run works

1. The provider sends the event to your connection's webhook URL,
   `/integrations/webhooks/<provider>/<connectionId>`. Cloud Harness checks the
   signature against the connection's secret, and the timestamp where the provider
   sends one, before reading anything.
2. Each enabled rule on that connection is compared with the event. One delivery can
   add several labels and change a state at once; every label and state rule it
   satisfies matches. The sender must also pass the bot and actor filters.
3. A matching rule queues a run. A run opens a new workspace with no network access,
   starts an agent with your model profile, instructions, and limits, and waits for
   the agent to finish.
4. The agent's final message is kept on the run page. If the rule says so, it is also
   posted to the source (see [What gets posted back](#what-gets-posted-back)).
5. The workspace is closed.

Events that are not a label or state change, such as the `ping` GitHub sends when you
create the webhook, are accepted and listed as ignored.

## Set it up

### 1. Create a connection

On **Connections**, choose **New connection**, pick the provider, and name it. Jira also
asks for your site URL (for example `https://example.atlassian.net`). For Linear and
Jira, add the [outbound credential](#outbound-credentials) here if the rules should post
answers back.

The dialog shows the **Payload URL** and the signing **Secret** once; copy both before
choosing **I saved the secret**. The secret cannot be shown again; **Rotate secret**
issues a new one. GitHub, Jira and custom senders use the secret Cloud Harness
generated, so you paste it into the provider rather than the other way round. A Linear
connection can instead store the secret Linear issued in the optional **Linear signing
secret** field (see [Linear](#_2-register-the-webhook-with-the-provider) below); the
dialog then shows no secret.

### 2. Register the webhook with the provider

**GitHub.** In the repository's (or organisation's) **Settings → Webhooks → Add
webhook**, paste the payload URL and secret, set the content type to
`application/json`, and select the **Issues** and/or **Pull requests** events. GitHub's
first `ping` should appear on **Deliveries** as ignored.

**Linear.** A webhook created on Linear's settings page signs with a secret Linear
generates; the page has no field to set your own. A Linear connection can store that
secret instead of the generated one: paste it into **Linear signing secret** when you
create the connection, or into the same field of **Rotate secret** on its card. Leave
the field empty to get a generated secret instead. The field is write-only (16 to 256
printable ASCII characters, no spaces): it is cleared as soon as you submit, sealed like
the generated secret and never shown again, and the card shows **Signing secret: Issued
by Linear**. The same value is the write-only `signingSecret` on the Dashboard API routes
`POST /dashboard/api/v1/automations/connections` (create, with `"provider": "linear"`)
and `POST /dashboard/api/v1/automations/connections/<connection id>/rotate-secret`
(with `expectedGeneration`). Both need a signed-in Dashboard session and its CSRF
header, like every Dashboard change. The value is sealed like the generated secret and
never shown again, and the call returns no secret, because Linear already shows it to
you. The connection then reports `secretSource: "supplied"`; the generated secret stops
working, and rotating without a value goes back to a new generated secret
(`secretSource: "generated"`).

To keep the generated secret instead, create the webhook through
[Linear's GraphQL API](https://linear.app/developers/webhooks), which accepts
the connection's secret. Only a workspace
admin (or an OAuth app with the `admin` scope) can create webhooks. With an admin's
personal API key:

```sh
curl https://api.linear.app/graphql \
  -H "Authorization: $LINEAR_ADMIN_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"query":"mutation($input: WebhookCreateInput!) { webhookCreate(input: $input) { success webhook { id } } }",
       "variables":{"input":{"url":"<payload URL>","secret":"<secret>","resourceTypes":["Issue"],"allPublicTeams":true,"label":"Cloud Harness"}}}'
```

Use `"teamId": "<team id>"` instead of `allPublicTeams` to watch one team. Keep the
returned webhook id: after **Rotate secret**, set the new secret with
`webhookUpdate(id: "<webhook id>", input: { secret: "<new secret>" })`. The same call
works for a webhook created on Linear's settings page. If you would rather keep a
secret Linear generates, call `webhookRotateSecret(id: "<webhook id>")` and store the
returned secret on the connection with **Rotate secret** (or the rotate route's
`signingSecret`).

**Jira.** As a Jira administrator, open **Settings → System → WebHooks** and choose
**Create a WebHook**. Paste the payload URL, paste the secret into the **Secret** field
(do not use **Generate secret**), and select the **Issue → updated** event. An optional
JQL filter such as `project = ENG` narrows what Jira sends. See Atlassian's
[webhook documentation](https://developer.atlassian.com/cloud/jira/platform/webhooks/)
for the admin steps.

**Custom.** Your own system signs and posts the envelope described in
[Custom webhooks](#custom-webhooks).

### 3. Create a rule

On **Rules**, choose **New rule**, pick the connection, and fill in:

- **When:** for GitHub, the repository (`owner/name`), the added label, and the events;
  for Linear, an optional team key and either a label or a target workflow state; for
  Jira, the project key and either a label or a target status; for a custom
  connection, the event name and an optional label. GitHub, Linear, and Jira rules can
  ignore bot senders and name the actors allowed to trigger them. Name each actor by a
  stable identifier: a GitHub login, a Linear user id (or email; an email matches only
  when Linear includes it in the webhook), or a Jira account id. Display names never
  match, because anyone can change theirs.
- **Then:** the repository to check out (Linear, Jira, and custom rules only; a GitHub
  rule always uses its own repository), the model profile, your instructions, an
  optional branch or tag, the workspace tools the agent may use, and whether to post
  the answer back.
- **Coding (optional, GitHub rules only):** a policy project, a verify command, and a
  pull request base branch. Leave all three empty for a read-only run; see
  [Coding runs](#coding-runs).
- **Limits:** the run's time, token, and cost budget, a cooldown, and how many runs of
  this rule may hold a workspace at once.

A Linear, Jira, or custom event never chooses the repository, profile, tools,
instructions, or workspace: those all come from the rule.

### 4. Test it

**Test event** checks a sample event against the saved rule and tells you whether it
would match and, if not, which filter refused it. The sample form follows the rule's
provider (repository, team key, project key, or event name; label; target state). It
starts nothing.

### 5. Enable the rule

New rules start disabled, including every rule created through
[MCP](#manage-automations-from-mcp).

The exact limits and defaults are owned by
[`packages/contracts/src/automations-api.ts`](https://github.com/bestagentkits/cloud-harness-mcp/blob/main/packages/contracts/src/automations-api.ts).

## Custom webhooks

A custom connection accepts one fixed JSON body, so a sender can say what happened to
which resource but cannot name a repository, workspace, profile, tool, command, or
instruction. Unknown fields are refused. The schema is
`AutomationCustomEnvelopeSchema` in
[`packages/contracts/src/automations-api.ts`](https://github.com/bestagentkits/cloud-harness-mcp/blob/main/packages/contracts/src/automations-api.ts):

```json
{
  "version": 1,
  "event": "deploy.failed",
  "resource": { "id": "build-42", "title": "Nightly build failed", "url": "https://ci.example.com/builds/42" },
  "labelsAdded": ["triage"],
  "actor": { "login": "ci-bot", "isBot": true }
}
```

`event` selects the rule. Send one `label` or a `labelsAdded` list, not both; a rule with
a label matches when any of them equals it. `title` and `body` reach the agent as
untrusted text.

Every request carries three headers:

| Header | Value |
| --- | --- |
| `X-CloudHarness-Timestamp` | Current Unix time in seconds. Requests more than five minutes from the server's clock are refused. |
| `X-CloudHarness-Delivery` | A unique id per event (letters, digits, `.`, `_`, `:`, `-`). A repeated id, or the same timestamp and body again, is a duplicate; the same body sent later with a new timestamp and id is a new event. |
| `X-CloudHarness-Signature` | `v1=` followed by the hex HMAC-SHA256 of `<timestamp>.<raw body>`, keyed by the connection secret. |

Sign the exact bytes you send. In a shell:

```sh
body='{"version":1,"event":"deploy.failed","resource":{"id":"build-42"}}'
ts=$(date +%s)
sig=$(printf '%s.%s' "$ts" "$body" | openssl dgst -sha256 -hmac "$CLOUD_HARNESS_SECRET" | sed 's/^.*= //')
curl -X POST "$PAYLOAD_URL" -H 'Content-Type: application/json' \
  -H "X-CloudHarness-Timestamp: $ts" -H "X-CloudHarness-Delivery: $(uuidgen)" \
  -H "X-CloudHarness-Signature: v1=$sig" --data-raw "$body"
```

In Node.js:

```js
import { createHmac, randomUUID } from 'node:crypto';

const body = JSON.stringify({ version: 1, event: 'deploy.failed', resource: { id: 'build-42' } });
const timestamp = String(Math.floor(Date.now() / 1000));
const signature = createHmac('sha256', process.env.CLOUD_HARNESS_SECRET).update(`${timestamp}.${body}`).digest('hex');
await fetch(process.env.PAYLOAD_URL, {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    'x-cloudharness-timestamp': timestamp,
    'x-cloudharness-delivery': randomUUID(),
    'x-cloudharness-signature': `v1=${signature}`
  },
  body
});
```

A body that verifies but is not the envelope is listed as quarantined. Custom rules have
no bot or actor filters, because the sender is your own system, and they cannot post
back.

## What gets posted back

Posting is opt-in per rule. When it is on:

- **GitHub** keeps one progress comment per run: it is posted when the agent starts and
  edited with the answer, or with the error code, when the run ends: whether it completes,
  fails, loses its workspace, or you cancel it. For a run
  triggered from a pull request, a **Cloud Harness** check run on the pull request's
  head commit shows the same progress and ends as success, failure, cancelled, or timed
  out. If the [GitHub App](/dashboard/github) lacks the **Checks** permission, the
  check run is skipped and the comment carries on alone. If GitHub accepted the check
  run but its id could not be read back, completion looks it up by the run id it carries
  and completes it; a second check run is never created. Commenting needs issue write
  access on that repository (and pull request access for pull requests), and a private
  repository needs the App's repository access to open.
- **Linear** and **Jira** keep one comment per run in the same way, posted with the
  connection's outbound credential. A rule that posts the agent's answer cannot be
  saved on a connection that has none. If the credential is cleared later, the run still completes
  and keeps its answer, but shows **Publish failed**; the operator's runner log records
  the code `OUTBOUND_NOT_CONFIGURED`.

`@` mentions in a posted comment are neutralised, and posting never raises a new event
that could re-trigger the rule.

## Outbound credentials

Linear and Jira need a credential only to post comments; receiving webhooks never does.

- **Linear:** an API key from a Linear account that can comment on the watched teams.
- **Jira:** the account email and an
  [Atlassian API token](https://id.atlassian.com/manage-profile/security/api-tokens)
  for an account that can comment in the project. Set both together.

Credentials are stored sealed in the runner and are never shown again; the connection
only shows whether one is configured. They are sent only to Linear's API or to the
connection's Jira site, never to a workspace or agent. Set them when you create the
connection, or later with **Outbound credentials** on the connection card: the form
replaces the stored credential, and its fields start empty and are cleared as soon as
you save. **Clear credentials** (after a confirmation) removes the stored credential, so
runs keep completing but stop posting their answer back.

## Pages

Each section has its own address, so a filtered view can be bookmarked or shared:
`/dashboard/automations` (runs, with `?state=`, `?ruleId=` and `?publishState=`),
`/dashboard/automations/rules`, `/dashboard/automations/connections`,
`/dashboard/automations/deliveries` (with `?connectionId=` and `?state=`),
`/dashboard/automations/metrics` (with `?windowDays=1`, `7` or `30`), and
`/dashboard/automations/runs/<run id>`, the run page that notifications link to. If
automations are off, your identity may not manage them, or the runner does not answer,
the page says which instead of showing an empty list.

- **Runs** lists every run with its state, source issue or ticket, rule, workspace and
  agent, error code, publish status, and usage. A run's page shows its facts, the
  agent's answer, and the timeline of state changes, and offers **Cancel run** while
  it is still active. A coding run's page adds a **Coding** section: its phase,
  branch, commit, pull request, and every action the policy decided, with the
  decision, reason, and outcome, newest first, with **Show older actions** for
  earlier pages. Each action names the policy it was decided under (the global and
  project policy revisions, the advisor decision when one was consulted, and the
  approval that let a held step run) and links to its trace when it recorded one. A run
  waiting for your decision says so at the top and links to the
  [Approvals](/dashboard/approvals#agent-actions) page. These receipts stay readable after the workspace closes. They show
  commands and paths exactly as decided, so keep secrets out of verify commands.
- **Rules** lists rules with **Edit**, **Test event**, **Enable**/**Disable**, and
  **Delete**. A rule stays on the connection it was created for.
- **Connections** shows each connection's provider, webhook URL, last delivery, when
  its secret was last rotated, whether an outbound credential is set, and its health:
  deliveries by state over the last day and week, and the last quarantine reason. It
  offers **Deliveries** (that connection's deliveries), **Rotate secret**,
  **Outbound credentials** (Linear and Jira), **Enable**/**Disable**, and **Delete**. Deleting a connection also removes its rules,
  deliveries, and runs; it is refused while one of its runs is still active,
  publishing, or closing its workspace, so cancel those runs and wait for them to end
  first. If closing a run's workspace keeps failing, the run stops trying an hour after
  the longest workspace lifetime an operator can set (25 hours after it ended). By then
  the workspace is past its hard deadline and the runner's own expiry and cleanup take
  it from there, and the connection can be deleted.
- **Deliveries** lists what each provider sent and what happened: processed, ignored,
  or quarantined, the outcome, and how many runs it started. Filter by **Quarantined
  (dead letter)** to see deliveries that verified but could not be read; fix the
  sender and send the event again. Deliveries whose signature failed are refused and
  never listed.
- **Metrics** shows runs, success rate, cost, tokens, and latency (median and 95th
  percentile) per provider and per rule, over the last 1, 7, or 30 days. Cost and
  tokens include what the agent last reported for runs that were cancelled, expired,
  or failed.

### Replay

**Replay** on a processed delivery matches its stored event against the
rules as they are now, for example after you add or fix a rule, and starts a run for
each new match. It is subject to the same cooldown and one-run-per-resource limits as a
live delivery. A rule that already ran from that delivery is skipped, so replay cannot
retry a failed run of the same rule. The issue title and body are cleared after the
first match, so a replayed run's prompt has no event text. Ignored and quarantined
deliveries have no stored event and cannot be replayed.

## Manage automations from MCP

Clients connected to the remote MCP endpoint can list and create rules, disable a rule,
and list, read, and cancel runs with the `automation_*` tools
([tool reference](/reference/tools#automations)). Reading needs the `workspace:read`
scope and changing anything needs `workspace:write`. A rule created this way is always
saved disabled; review and enable it here. Connections, secrets, and outbound
credentials are managed only on this page.

## Safety defaults

- **Read-only agent.** Without a coding block the agent can only list, read, and
  search files, and nothing is pushed: the only thing a run can write to the source is
  the optional comment (and, on GitHub, the check run).
- **No network in the workspace,** and the agent is held to the rule's budget.
- **Event text is untrusted.** The title and body, and other text the provider chooses
  (state names, added labels, links, a custom event's resource id), are passed to the
  agent as data, clearly separated from your instructions. The title and body are not
  kept after matching, and the raw webhook is never stored.
- **No loops or pings.** Bot senders are ignored by default, this harness's own GitHub
  App is always ignored when the operator configured its slug, and posting never
  raises a label event.
- **One run at a time per resource.** Adding the label again while a run is active does
  not start another, and a cooldown applies after a run ends.
- **Rotate secret** takes effect immediately: update the provider right away, because
  deliveries signed with the old secret are refused.

## Notifications

MCP clients that support events, such as ChatGPT, can subscribe to
`cloudharness.automation.completed` and `cloudharness.automation.failed`, optionally
narrowed to one rule or run. An event carries ids and status only; read the answer on
the run page or with `automation_run_get`.

## Coding runs

A GitHub rule with the **Coding** fields filled turns a labelled issue into a pull
request. Linear, Jira, and custom rules cannot use coding fields. It needs the operator to set `AGENT_CODING_ENABLED=true` on the runner, which in turn
needs [Agent Policies](/dashboard/agent-policies) and automations to be on.

1. The run starts only if the project's execution policy allows it. The policy
   revisions it started under are pinned: editing or rolling back the policy stops
   the run.
2. The agent gets a fixed coding tool set: read, write, and patch files, run
   commands, and see the Git status and diff. Each write or command is checked against
   the policy before it happens. A refused call never reaches the workspace, and the
   agent sees why. Editing a lockfile or `package.json` counts as installing a
   package, not as an edit. The agent runs a command either as plain words or as a
   list of arguments that runs with no shell. The policy's command list is matched
   word by word, so an argument containing a space or a quote never counts as
   several words, and Cloud Harness runs exactly the list it checked. Shell syntax
   such as pipes, `&&` or `sh -c` is refused.
3. When the agent ends, Cloud Harness runs your verify command. If it fails, nothing
   is committed, the run fails with `CODING_VERIFY_FAILED`, and the diff is kept as a
   workspace artifact.
4. If it passes, Cloud Harness itself commits the change, pushes a new
   `agent/<issue>-<id>` branch, and opens a pull request against your base branch,
   with `Closes #<issue>` in its description. The agent never holds the credential
   that publishes, a push never overwrites an existing branch, and nothing is ever
   merged or deployed. Cloud Harness reads the checkout itself before committing. It
   then checks the commit again in the isolated copy it pushes from, so settings or
   history the agent left in the checkout cannot hide anything. Nothing is pushed if
   something else committed (`HEAD_MOVED`), the run's branch already exists
   (`BRANCH_EXISTS`), the commit is not its own (`COMMIT_UNVERIFIED`), or the commit
   touches a path the policy does not allow.

A run over the policy's concurrent-run limit waits to start until an earlier coding
run finishes.

Every step is recorded before it runs, so a redelivered webhook, a restart, or a
crash continues the same run instead of starting over or pushing twice. If GitHub
cannot confirm whether a push or pull request happened, the run stops with
`EFFECT_UNKNOWN` and is not retried: check the repository before labelling again.

A policy decision of **Require approval** on one of Cloud Harness's own steps (verify,
path check, commit, push, or opening the pull request) pauses the run as **Waiting for
approval** when the operator sets `AGENT_APPROVALS_ENABLED=true`. Decide it on the
[Approvals](/dashboard/approvals#agent-actions) page: approving resumes the run, which
performs exactly that step once; denying fails it with `APPROVAL_DENIED`. With approvals
off, or for an agent's own tool call, **Require approval** fails the step instead. A
waiting run keeps its workspace and concurrency slot, and the wait does not count
against its time budget. To stop all coding runs at once, the operator sets
`AGENT_CODING_ENABLED=false`; running ones fail with `CODING_DISABLED` before
anything else is published. Branches and pull requests already opened stay for you
to review or close.

The workspace still has no network. If the operator also sets
`AGENT_CODING_PACKAGE_INSTALL_ENABLED=true` and the policy allows each package, the
repository's npm lockfile is installed once before the agent starts, in a separate
short-lived container with install scripts off. Only lockfiles that pin every package
to a registry tarball with a sha512 integrity are accepted.

The rule's model profile must allow the coding tools, including the policy-gated
`exec_run`, `git_status`, `git_diff`, `files_write_batch`, `git_log`, and `github_read`; see
[Models](/dashboard/models) for how to add them.

## Not yet supported

Approval holds outside a coding run's own steps (an agent's own tool call that needs
approval fails instead of waiting); coding runs for Linear, Jira, or custom rules;
Linear or Jira OAuth apps; and custom payload mappings other than the fixed envelope.

If deliveries fail or runs do not start, see
[Troubleshooting](/troubleshooting#_32-automation-deliveries-fail-or-no-run-starts).
