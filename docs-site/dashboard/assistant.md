---
title: Assistant
description: Ask the embedded Cloud Harness operator agent to find, explain and prepare Dashboard actions, with every change confirmed by you.
---

# Assistant

The new dashboard has an embedded assistant: a Dewee agent that knows the Dashboard and can reach Cloud Harness on your behalf. Open it with the **Assistant** button in the top bar, or pick **Ask the assistant** in the command palette (`Ctrl+K` or `Cmd+K`). It is available once the instance owner has [enabled it](#enabling-the-assistant).

## Floating or docked

By default the assistant opens as a floating popup. To keep it beside your work instead, open **Display preferences** in the top bar and set **Assistant** to **Docked pane**. The pane sits to the right of every page (it covers the screen on narrow windows) and stays open as you or the assistant move between pages, so a conversation started on Home carries on in a workspace. The **Assistant** button shows and hides it; **Undock assistant** in the pane's header returns to the popup with the same conversation. Switching layout while the assistant is still replying stops that reply.

Below the chat, the docked pane also shows what is [waiting on you](#approvals-in-the-docked-pane), the [mission](#missions-from-the-assistant) you started from it, and lists the steps the assistant took on the page in this tab, such as `navigate` or `prepare_project_create`, with how each ended: done, failed or declined. It shows only the action name and its outcome, and it is cleared when you reload.

## Approvals in the docked pane

While requests wait for your decision, the docked pane shows them as cards under **Waiting on you**, the same pending list as the **Waiting on you** section of [Approvals](/dashboard/approvals#waiting-on-you). Each card names the kind of request, its workspace, when it expires and its shortened digest, and an agent action's **Details** shows the same redacted, bounded summary as on the Approvals page. While the pane is open the list refreshes every 15 seconds (paused while the browser tab is in the background), so a request raised meanwhile appears without a reload. **Hide** folds the list away. When nothing is waiting the list is not shown; right after you decide the last card, a short *Nothing is waiting on you.* line takes its place.

- **Approve** and **Deny** open the same confirmation as on the Approvals page, repeating the full digest the decision names. **Approve & remember** shows the runner's preview of the policy rule and the weakenings you confirm first.
- **Activation** and **Reconnect** requests only offer **Open settings**, which opens the page where you resolve them.
- A request that changed, was already decided (for example in another tab) or expired before your decision is refused, and the card explains why with the Approvals page's message and refreshes. A request past its expiry reads **Expired** with no buttons. If the list cannot be loaded, the pane says requests may be waiting and offers **Retry**, rather than hiding it.

Cards show the same advisory risk badge and review-bundle diff previews as the [Approvals](/dashboard/approvals) page.

The cards belong to the Dashboard, not to the assistant: the assistant cannot read them as an action, press their buttons or decide a request in any other way, and asking it to approve something does nothing. Only your click on a card, then on the confirmation, sends the decision, with your Dashboard session like any other change.

## What it can do on the page

The assistant sees a small summary of the page you are on (the route, filters, selected ids, counts and states of the visible items) and can:

- **Open pages and tabs**, such as a workspace's Runtime tab or one project.
- **Read what you see**, to answer "what needs attention here?" or "which workspace expires first?".
- **Set filters** on list pages, reflected in the address so a reload keeps them.
- **Open a create flow** (for example **New project**) for you to fill in.
- **Prepare a change**, such as creating a project or environment, renewing a workspace lease, enabling an MCP server, cancelling an agent, revoking an API key or deleting a global secret.
- **Prepare a mission** on Home or in a workspace: see [Missions from the assistant](#missions-from-the-assistant).

## Missions from the assistant

On Home (name the workspace) or in an open workspace, you can ask the assistant to start a mission: a coding agent with a shared budget that the helpers it spawns draw from. The assistant prepares the start with the task, read-only or edit access (read-only unless you ask for edits; the Dashboard server accepts only these two tool sets), a budget in US dollars (default 5), a time limit (default 60 minutes) and how many helpers may run at once (default 3). Like every change, it waits for you in the confirmation dialog and nothing starts until you click **Start mission**.

Once it started, the pane shows the mission under the chat: the agent's state, the mission state, members and active helpers, the deadline and how much of the cost pool is committed. While the pane is open and the mission runs, it refreshes every 5 seconds; it stops once the mission ends. **Open the mission agent** opens its agent page, where you can follow its logs, cancel it or verify it. **Dismiss** stops following it in the pane; the mission keeps running. The assistant can read the same status (states and counts only, never the prompt, output or logs). The followed mission is forgotten when you reload.

A mission never bypasses anything: the policy gate decides every action it takes, and actions held for approval appear as cards under **Waiting on you**.

## Every change waits for you

A prepared change is never sent by the assistant. The Dashboard builds the exact request itself and shows it to you in a confirmation card: what kind of change it is, a risk badge (**Change**, **Destructive** or **Irreversible**) and the settings it sends in plain words. **Inspect raw payload** opens the exact request that will be sent: the method, the address and the JSON body. Nothing is sent until you click the confirm button. **Cancel** (or `Escape`) declines it, and the assistant is told you declined. If the assistant stops the request before you decide, for example when its conversation ends, the dialog closes and nothing is sent. A request you already confirmed finishes sending even if the assistant stops meanwhile; check the page for its result. Changes that cannot be undone say so in the dialog. Navigating, reading the page, setting filters and opening a create flow change only what you see, so they run without a dialog.

Some actions are never available to the assistant on the page: creating secrets or API keys, verifying a mission, and approving or denying any approval request. Use their pages, or the approval cards in the docked pane, for those.

## What it never sees on the page

Secret values, one-time API keys, file contents, terminal output, diffs and logs are never part of the page summary or of the results the assistant receives. The assistant's own visitor session lives in memory only. Your browser keeps a few non-credential entries: the widget's conversation id and which action list it already sent (`dewee-webchat:conv:*`, `dewee-webchat:actions:*`), the ids of workspaces you opened recently for the command palette (`ch-dashboard-recent-workspaces`), and your display preferences, including the assistant layout (`ch-dashboard-preferences`). When a change fails, the assistant is told only the kind of failure and its HTTP status; the full server message appears in your notification.

## Its access to Cloud Harness

Besides the page, the assistant's agent has its own Cloud Harness MCP connection with a full-scope API key that the instance owner created for it. Through that connection it can read, write and run commands in workspaces like any other MCP client, and those calls do **not** go through the confirmation dialog. Treat the agent as a trusted operator account. Revoking its key on [API Access](/dashboard/api-keys) is the way to remove that access; turning the assistant off does not revoke it.

## Enabling the assistant

The instance owner enables the assistant by connecting the Dashboard to a Dewee gateway and creating the operator agent there. The settings are `DEWEE_GATEWAY_URL`, `DEWEE_GATEWAY_TOKEN` and `DEWEE_WEBCHAT_SECRET` (see [environment variables](/reference/environment-variables)). Until all three are set, every assistant request is refused as disabled.

If the assistant answers every message with "The Dewee gateway request failed." while the gateway is reachable, the agent is most likely not shared with your chat user: share it on the gateway as the [deployment guide](https://github.com/bestagentkits/cloud-harness-mcp/blob/main/docs/deployment.md#enable-the-dashboard-assistant-dewee) describes. "The agent run failed." points at the agent's model provider, for example an exhausted credit balance, rather than at Cloud Harness.
