---
title: AI Tools Integration Overview
description: Compatibility matrix and connection protocols across major AI tools and IDEs.
---

# AI Tools Integration Overview

Cloud Harness MCP is compatible with all leading AI agent environments, IDEs, and coding tools. Depending on the client's authentication capabilities, you will connect using either **Managed OAuth** or a **Static API Key**.

## Compatibility Matrix

| AI Tool / Client | Connection Mode | Target Endpoint | Configuration Surface |
|---|---|---|---|
| **ChatGPT** | Managed OAuth | `https://harness.zuey.me/mcp` | Web Settings → Apps → Create Custom MCP |
| **Claude Desktop** | Managed OAuth (recommended) or Static API Key | `https://harness.zuey.me/mcp` (OAuth) or `https://api.harness.zuey.me/mcp` (key) | Connectors UI (OAuth) or `claude_desktop_config.json` (key) |
| **Claude Code** | Static API Key | `https://api.harness.zuey.me/mcp` | `claude mcp add` / env var |
| **Cursor IDE** | Static API Key | `https://api.harness.zuey.me/mcp` | Settings → Features → MCP |
| **OpenAI Codex** | Managed OAuth (recommended) or Static API Key | `https://harness.zuey.me/mcp` (OAuth) or `https://api.harness.zuey.me/mcp` (key) | `~/.codex/config.toml` |
| **Gemini (web app)** | Managed OAuth | `https://harness.zuey.me/mcp` | Custom connected apps; may need a [registered client](/ai-tools/gemini#_3-if-gemini-asks-for-a-client-id-and-secret) |
| **Gemini CLI** | Static API Key | `https://api.harness.zuey.me/mcp` | Environment header / CLI flags |
| **Google Antigravity** | Static API Key | `https://api.harness.zuey.me/mcp` | Antigravity MCP Settings |
| **Grok / xAI** | Static API Key | `https://api.harness.zuey.me/mcp` | Responses API tool definitions |

To connect a static-key client to the [MCP Gateway](/mcp-gateway) instead, use the same key with `https://api.harness.zuey.me/mcp-gateway`.

---

## Tool Profiles

Add `?profile=core` to the endpoint, for example `https://api.harness.zuey.me/mcp?profile=core`, to
list a short core tool set (open a workspace, read, search, edit, run commands, finalize, wait on
operations, and run subagents) plus `tools_discover`. The model calls `tools_discover` to find the
other tools by keyword or domain (`git`, `github`, `memories`, ...) and then calls any of them by name.
The core list is about an eighth of the size of the full one, which leaves more of the model's
context for your work.

- **Nothing is taken away.** Every tool stays callable under either profile, with the same
  permissions. A profile changes only what the client lists up front.
- **`full` is the default.** Without `profile`, or with `profile=full`, the client lists every tool
  exactly as before.
- **Static-key clients** (Claude Code, Cursor, Codex, Gemini CLI, Antigravity, Grok): use the
  `?profile=core` URL shown on their pages.
- **Managed OAuth clients** (ChatGPT, Claude, Gemini web app): `?profile=core` works on
  `https://harness.zuey.me/mcp` too. If a client will not keep the query through sign-in, connect
  with the plain URL; you then get the full list.
- An unknown or repeated value, such as `?profile=CORE`, is refused with HTTP 400 `invalid_profile`.

---

## Prompts and Workspace Context

Clients that show MCP prompts offer four workflow starters: **fix-issue** (repository URL and issue
number), **review-pr** (repository URL and pull request number), **ship-feature** (repository URL and
a feature description), and **multi-repo-change** (two to ten repository URLs and the change). A
prompt only fills in instructions for the model; every step still runs through the normal tools.
Prompts are offered on the hosted endpoints only, not by a local stdio server.

Clients that read MCP resources can attach live workspace context without a tool call:
`cloudharness://workspaces/<workspaceId>/summary`, `.../git-status` (branch, change counts, changed
paths, diff sizes), and `.../agents` (subagent states). They are read-only and bounded, and a
workspace you do not own reads as not found.

---

## Errors That Say What to Do Next

When a call fails for a reason you can fix, such as an approval waiting on the Dashboard, a branch
that moved, a limit, or a missing default model, the result names the next step: a short summary,
often a tool call to make next, and, where your instance serves the Dashboard, the page to open
(for example `/dashboard/approvals`). The link is a fixed Dashboard path and never contains IDs or
tokens. It is relative to your harness address (the host that serves `/mcp` and `/dashboard`), not
the API-key edge; sessions that connect with a managed API key get no link.

A coding agent your AI tool started can also report `ACTION_DEFERRED` for a file edit: the policy
holds that edit for your approval, so it is staged on the runner instead of written, and the agent
keeps working. When the agent finishes, you review all of its held edits at once as one **Review
bundle** on the [Approvals](/dashboard/approvals#a-review-bundle-of-held-edits) page. Your AI tool
cannot approve it, and nothing changes in the workspace until you do.

---

## Staying Signed In (Managed OAuth)

Managed OAuth clients sign in once in the browser and then refresh short-lived access tokens silently. They sign in again only when the OAuth grant expires. An operator sets that duration in **Dashboard → [Settings](/dashboard/settings#mcp-oauth-sessions) → MCP OAuth sessions**; **Stay signed in** uses the provider maximum. Static API key clients are unaffected: their key's own expiry applies. If a client keeps asking you to sign in, see [Troubleshooting](/troubleshooting#_6-frequent-mcp-sign-out-or-re-authentication-prompts-in-ai-tools).

---

## Inline Workspace Explorer (MCP Apps)

Hosts that render MCP Apps (`io.modelcontextprotocol/ui`), such as ChatGPT and Claude, can show a
read-only workspace explorer inline: files with bounded previews, Git status and diffs, and task
states. It reads only through existing read tools, authorized like any other call, and other clients
get the same summary as text. See [Inline workspace explorer](/ai-tools/mcp-apps).

---

## Native Skills Support

Clients that implement the MCP Skills extension (`io.modelcontextprotocol/skills`, protocol revision
`2026-07-28`) can discover and read your built-in and owner skills directly from the HTTP `/mcp`
endpoint. Serving a skill does not activate it: the client decides whether to load it, and any script
still runs only through `skills_run`. Other clients keep using the `skills_list`, `skills_read`, and
`skills_run` tools. See [Skills over MCP](/agent-toolkits#skills-over-mcp-native-client-skills).

---

## Model Setup from Your AI Tool

Any connected client can prepare the model profiles your subagents use, so you can ask it to
"pick a cheap model for reviews and set up a profile". The `model_*` tools list providers and
your connected keys, search the catalog, check a connection, dry-run and save profiles, and read
estimated spend. Three things stay with you on the Dashboard [Models page](/dashboard/models):

- **Keys.** Add provider keys on the Dashboard. No tool accepts or returns a key.
- **Activation.** A profile your AI tool creates arrives **Disabled**. Review it and click
  **Activate** before `agent_spawn` can use it.
- **Escalations.** Raising a limit or lowering a price, widening an agent's proxy tools, or
  pointing a Custom key at a new URL returns `OWNER_APPROVAL_REQUIRED`; make that change on the
  Dashboard. See [Troubleshooting](/troubleshooting#_31-model-profile-create-model-profile-update-or-model-connection-verify-returns-owner-approval-required).

`model_profile_update` is marked destructive, and `model_connection_verify` spends a few
provider tokens, so a client that asks before such tools will prompt for them. The full flow is
in [Model Providers](/reference/model-providers#api-and-mcp-examples).

## Continuing Subagent Work

By default each `agent_spawn` agent is one-shot: when it ends, its conversation is gone, and a
follow-up is a new agent that your AI tool briefs again. When the operator turns on session
persistence, your tool can pass `continueFrom` with an ended agent's ID, and the new agent starts
with that agent's conversation on the same model profile. An opt-in durable engine
(`runtime: "pi-durable"`) is available for long tasks that may be interrupted; leave `runtime`
out otherwise. After a crash, the streamed text and tool output in a durable agent's logs can be
up to about one second ahead of its stored session, so a continuation may not repeat it exactly. Both are off unless the operator enables them, and a stopped agent is never
reported as successful. The operator can also enable the official Codex CLI or Claude Code as
engines (`runtime: "codex"` or `"claude-code"`): each agent is one noninteractive CLI turn that works
through the same workspace tools and model gateway, is never continuable, and does not take
steering messages: `agent_message` returns a receipt that ends `REJECTED` for them. On Pi, the
same receipt moves from `SENT` to `ACKNOWLEDGED` and `APPLIED` as the engine queues the message and
hands it to the model; call `agent_message` again with the same key to read the current state. Codex needs a model profile on the Responses API and Claude Code one on the
Anthropic Messages API. If the instance owner opts in, `accountConnectionId` runs such an agent on the
owner's own subscription login instead: the login is mounted only into that agent's container, which
reaches only the provider's hosts. With runtime account admission on, it may also name the API-key
account whose key the chosen model profile uses; a refused spawn's message starts with the account
reason, such as `REVOKED` or `QUOTA_EXHAUSTED`. Field details are in the [tool reference](/reference/tools#agent-spawn),
and the errors you may see are in [Troubleshooting](/troubleshooting#_32-agent-spawn-returns-not-supported-for-continuefrom-or-runtime-pi-durable).

---

## Security Best Practices for Clients

1. **Keep Secrets Local:** Never paste API keys into prompts, git commits, or shared project configs.
2. **Use Environment Variables:** Reference tokens via environment variable substitution (e.g. `$CLOUD_HARNESS_MCP_TOKEN`) in tool config files whenever supported.
3. **Approval Modes:** For tools modifying the filesystem or Git (`files_write`, `git_push`), configure your AI client to require interactive confirmation before execution.
