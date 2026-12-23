---
title: Runtime Accounts
description: Connect the accounts the managed Codex CLI and Claude Code runtimes run on, and sign a subscription in.
---

# Runtime Accounts

A runtime account is the identity a managed coding CLI (Codex CLI or Claude
Code) runs on when an agent is started with `runtime: "codex"` or
`"claude-code"`. Open **Settings > Runtime accounts**
(`/dashboard/settings/runtime-accounts`).

The managed runtimes are off by default. Each one needs its operator flag, and
a subscription sign-in needs a second, per-CLI owner flag. See
[environment variables](/reference/environment-variables) for
`AGENT_CODEX_RUNTIME_ENABLED`, `AGENT_CLAUDE_CODE_RUNTIME_ENABLED`,
`AGENT_CODEX_NATIVE_LOGIN_ENABLED` and `AGENT_CLAUDE_CODE_NATIVE_LOGIN_ENABLED`.
Subscription sign-in also needs the runner keyring (`SECRET_KEYRING_FILE`);
without it the runner refuses to start with either sign-in flag on.
The page shows, for each CLI, whether sign-in is available on this instance.

## Account types

- **Stored provider key.** The account points at an OpenAI or Anthropic key
  you already added on the [Models](/dashboard/models) page. You choose the key
  from a list. A key is never typed, shown or sent on this page. The key stays
  encrypted on the runner and is used only through the Model Gateway. By
  default an agent cannot be launched on a stored-key account by its id:
  `agent_spawn` `accountConnectionId` accepts only a signed-in subscription
  account. When the owner turns on runtime account admission
  (`AGENT_RUNTIME_ACCOUNT_ADMISSION_ENABLED`), it also accepts a stored-key
  account, but only together with a model profile that uses that same key,
  and revoking the account then stops the agents launched on it.
- **Subscription sign-in.** The CLI signs in to your own subscription. Its
  login is kept in an isolated home on the runner and mounted only into this
  account's agent containers. Code those agents run can read the login while
  they run. Turning the flag on is your acceptance of that exposure, as
  described in the
  [security model](https://github.com/bestagentkits/cloud-harness-mcp/blob/main/docs/security-model.md).

## Sign a subscription in

1. Select **Add account**, choose **Subscription sign-in**, pick the CLI and
   give the account a label. It is created as **Sign-in required**.
2. Select **Sign in** on the account. The runner starts the CLI's own sign-in
   in a short-lived container that can reach only the provider.
3. The page shows a link and a one-time code. Open the link, sign in to your
   account and enter the code. The page checks for the result every few
   seconds.
4. When the provider confirms, the account turns **Active**. Choose it as the
   **Runtime account** when you start a Codex CLI or Claude Code agent from the
   [Agents page](/dashboard/agents#run-a-pi-agent),
   or pass its connection id as `accountConnectionId` to `agent_spawn`.

Only the link and the code reach your browser, and only while the sign-in is
open. Neither is saved in browser storage. A code expires after 15 minutes.
Starting again while a sign-in is open shows the same one. **Cancel sign-in**
stops it.

Only Codex CLI supports this today. The pinned Claude Code shows no
device-code sign-in, so the page shows it as not supported yet
([#863](https://github.com/bestagentkits/cloud-harness-mcp/issues/863)).

## Health and quota

When the owner turns on runtime account admission
(`AGENT_RUNTIME_ACCOUNT_ADMISSION_ENABLED`), the page adds a **Health and
quota** table. For each account it shows what a new agent on it would meet
now:

- **Admission**: **Admittable**, or the reason a new agent is refused:
  **Sign-in required**, **Revoked**, **Cooling down** (the provider
  rate-limited a recent run; this is backoff, not spent quota), **Provider
  unavailable** (native sign-in is off for the CLI, or the provider failed
  several of your runs in a row) or **Quota exhausted**. **Quota unknown**
  means no fresh quota is known; agents are still started.
- **Cooldown**: when a cooldown ends.
- **Provider circuit**: your own circuit for the account's provider. It opens
  after repeated provider errors, refuses new agents until the time shown,
  and closes after a successful run. Other users' runs never open yours.
- **Quota windows**: each known window, its remaining and used amounts, its
  source and freshness, and when it resets. An unknown amount reads
  **Remaining unknown**, never zero. When a Claude Code subscription's
  included usage runs out, the account shows **Exhausted** from the CLI's
  usage-limit event with an unknown reset time, until a run succeeds again or
  the evidence goes stale.

The table only shows state; nothing on it resets a cooldown or a circuit. It
is not a promise that a later agent is admitted, because the model, project
and budget are checked only at launch. With admission off, the page says
health is not tracked, which does not mean healthy.

Account pools and the Model Gateway's failover between accounts are not shown
yet ([#887](https://github.com/bestagentkits/cloud-harness-mcp/issues/887)).

## Revoke and delete

- **Revoke** stops new agents from using the account and stops agents
  already running on it. It removes a subscription login from the runner.
  You cannot undo it.
- **Delete** removes the account record and any subscription login. A stored
  provider key it used stays on the Models page.

Both ask for confirmation. If someone changed the account in the meantime,
the page reports a conflict and reloads it.

## From an AI client

`runtime_account_list` is read-only and lists your accounts with their
connection ids and status, and the same health and quota the page shows. No MCP tool creates, signs in, revokes or deletes
an account. See the [tools reference](/reference/tools).
