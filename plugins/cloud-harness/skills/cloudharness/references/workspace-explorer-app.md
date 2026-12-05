# Inline workspace explorer (MCP Apps)

The remote HTTP endpoints serve a read-only MCP Apps view
(`io.modelcontextprotocol/ui`): an inline explorer for one workspace's files,
Git changes, and managed tasks. Local stdio mode and the MCP gateway surface
do not serve it.

<!-- cloudharness-tool:workspace_show_ui -->
### `workspace_show_ui`

Show the inline workspace explorer for one workspace.

- Optional: `workspaceId` (defaults to the endpoint's bound workspace on
  `/mcp/workspaces/<workspaceId>`, otherwise the active workspace),
  `repositoryId` (a `repo_` id or alias; the repository the Files and Git tabs
  open on in a multi-repository workspace, default the primary one), and `view`
  (`files`, `git`, or `tasks`; default `files`).
- Resolves and authorizes the workspace through `workspace_status`, so a
  missing, foreign, closed, or expired workspace is refused the same way.
- Returns `data.workspaceId`, `data.view`, the requested `data.repositoryId`,
  and `data.workspace` (status, ref, repository URL, network profile, lease
  times and warnings, and for a multi-repository workspace
  `primaryRepositoryId` and `repositories`). Hosts with MCP
  Apps render `ui://cloud-harness/workspace-explorer-v1.html` from it; other
  clients just get the summary.
- Read-only, idempotent, and safe to repeat. It never runs a command or changes
  the workspace.

## When to use it

- Use it when the user wants to look around a workspace themselves: browse the
  tree, preview a file, inspect a diff, or watch task states.
- Do not use it as your own way to read the workspace. For your reasoning, call
  `files_list`, `files_read`, `git_status`, `git_diff`, `tasks_list`,
  `tasks_status`, or `tasks_graph` directly; the view's reads are not returned
  to you.
- In a client without MCP Apps, it only returns the summary. Say so and use the
  read tools instead of calling it again.

## What the view does

- It calls only `workspace_status`, `files_list`, `files_read`, `git_status`,
  `git_diff`, `tasks_list`, `tasks_status`, and `tasks_graph`, through the
  host. Each call is authorized like yours; selections in the view are not
  permission grants.
- In a multi-repository workspace it reads one repository at a time:
  `files_list`, `files_read`, `git_status`, and `git_diff` carry the selected
  `repositoryId`, and the user can switch repositories in the view. The runner
  validates the selector, so an unknown one shows its `INVALID_INPUT` refusal;
  pass a listed alias or id instead.
- On a workspace-bound endpoint the binding scopes only the Skills extension;
  the view's reads, like yours, are not confined to it.
- It holds no credentials, loads nothing from the network, and shows
  repository content as plain text only. Its CSP is the host-enforced
  `_meta.ui.csp` (empty allowlists); the document sets none of its own.
- Files beside the checkouts of a multi-repository workspace are not browsable
  in the view; list them yourself with `files_list` and no `repositoryId`.
- Reads are paged and bounded; beyond a bound it tells the user to ask for the
  rest, which you then page with the matching tool.
- An expired lease, a closed workspace, a missing workspace, and denied access
  are explicit states. For an expired lease, offer `workspace_recover`; for a
  closed one, a new `workspace_open`.

Related: [tool reference index](tool-reference.md),
[files and search](files-and-search.md), [Git and worktrees](git-and-worktrees.md),
[execution and tasks](execution-and-tasks.md).
