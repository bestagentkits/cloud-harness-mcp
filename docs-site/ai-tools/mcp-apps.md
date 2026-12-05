---
title: Inline workspace explorer (MCP Apps)
description: Browse workspace files, Git changes, and task states inline in ChatGPT, Claude, and other MCP Apps hosts, read-only.
---

# Inline workspace explorer (MCP Apps)

Cloud Harness serves a read-only **workspace explorer** as an
[MCP App](https://github.com/modelcontextprotocol/ext-apps): hosts that support
MCP Apps render it inline in the conversation. It has three tabs:

- **Files**: the directory tree with a bounded preview of the selected file.
- **Git**: branch and changed paths, plus a paged staged or unstaged diff, for
  all changes or one path.
- **Tasks**: managed task states, the dependency graph, and a task's output.

The explorer never runs a command or changes the workspace. It cannot write,
delete, commit, push, or close anything.

## Requirements

- A connection to the remote endpoint, `https://<host>/mcp` (Managed OAuth) or
  `https://api.<host>/mcp` (API key), set up as in the
  [ChatGPT](/ai-tools/chatgpt), [Claude Desktop](/ai-tools/claude), or other
  [client guides](/ai-tools/overview). The workspace-bound endpoint
  `/mcp/workspaces/<workspaceId>` serves it too.
- A host that renders MCP Apps (`io.modelcontextprotocol/ui`). Local stdio
  mode and the [MCP Gateway](/mcp-gateway) do not serve the explorer.

No server configuration is needed: the remote endpoints always list the view
and its tool.

## Open it

Open a workspace as usual, then ask the assistant to show it, for example
*"Show me the workspace explorer for my open workspace"* or *"Show the Git
diff in the explorer"*. The assistant calls the `workspace_show_ui` tool with
an optional `workspaceId` (default: your active workspace) and starting tab
(`files`, `git`, or `tasks`); the host then renders the explorer.

In ChatGPT, use a connector in Developer mode or a published workspace
connector, as described in [ChatGPT](/ai-tools/chatgpt). In Claude, use a
connector added through **Settings → Connectors**, as described in
[Claude Desktop](/ai-tools/claude). Host features and menu paths change
over time; follow the host's own MCP Apps documentation where it differs.

Clients without MCP Apps still get a useful answer: `workspace_show_ui`
returns the workspace summary as text and structured content, and the same
data stays available through `files_list`, `files_read`, `git_status`,
`git_diff`, `tasks_list`, `tasks_status`, and `tasks_graph`.

## What it can see

The explorer has no credentials and no network access of its own. Every read
is a normal tool call that your host makes on its behalf, and the server checks
it exactly as if the assistant had made it: you see only workspaces you own,
and a closed or expired workspace is refused. It calls only these read-only
tools: `workspace_status`, `files_list`, `files_read`, `git_status`,
`git_diff`, `tasks_list`, `tasks_status`, and `tasks_graph`.

Reads are paged and bounded. When a directory, file, diff, or task output is
larger than the explorer keeps, it says so; ask the assistant to page further
with the matching tool. Binary files are not previewed.

File contents, diffs, and task output come from the repository and are shown as
plain text only, never as markup or links.

## States you may see

| Message | Meaning |
|---|---|
| This view needs an MCP Apps host | The client does not render MCP Apps; use the tools directly. |
| Workspace lease expired | The workspace is in its recoverable grace period. Ask the assistant to run `workspace_recover`, or open a new workspace. |
| Workspace closed | The workspace was closed; open a new one. |
| Workspace not found | No workspace you own matches the request. |
| Access denied | This session may not read the workspace; reconnect or check the connector's account. |

The explorer follows your system's light or dark theme, or the host's theme
when the host provides one, and every control is reachable by keyboard (arrow
keys move between tabs).

See the [MCP API reference](https://github.com/bestagentkits/cloud-harness-mcp/blob/main/docs/mcp-api.md#mcp-apps-workspace-explorer)
for the protocol details and the [Tools Reference](/reference/tools) for the
`workspace_show_ui` schema.
