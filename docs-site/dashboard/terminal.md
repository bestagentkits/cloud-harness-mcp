---
title: Terminal
description: An interactive shell inside a workspace, opened from the operator dashboard.
---

# Terminal

The **Terminal** tab of a workspace cockpit (`/dashboard/workspaces/<id>/terminal`) opens
an interactive `bash` shell inside that workspace's executor. It is a real terminal:
full-screen programs, colours, job control, and window resizing behave as they would in
a local terminal.

The shell runs in the same sandbox as agent commands, with the same user, limits,
network profile, and environment. It does not run on the host or in the harness's own
services, and it gives you no more access than an agent working in that workspace has.


## Terminal dock

The **Terminal dock** button in the header (the terminal icon), **Ctrl+Shift+Backquote**
(the key left of 1) or **Toggle terminal dock** in the command palette shows a
dock at the bottom of every Dashboard page. The dock stays where it is when you move
to another page, and it never ends a shell by itself.

- **New or attach** shows the launcher. Pick an **ACTIVE** workspace (and, in a
  multi-repository workspace, a repository or the workspace root) and choose
  **Open terminal** to start a new shell in a new tab. You can have several tabs,
  including several in one workspace. **Running terminals** lists the shells that are
  still running, so after a reload you can **Attach** one again; the dock replays the
  output the harness still holds.
- **Hide** (the close icon, Escape outside the terminal, or the shortcut again) only
  hides the dock. Its shells keep running and pick up where they stopped when you show
  it again.
- **Detach** removes a tab and keeps its shell running; it appears under **Running
  terminals** again. **Close** ends the shell and every process it started, after a
  confirmation.
- **Full page** opens the workspace's Terminal tab with the same shell. It appears only
  on the tab that holds the workspace's first dock shell, the one its Terminal tab also
  shows; further shells in the same workspace have no Full page. **Expand**
  makes the dock fill the window, and the bar at its top edge changes its height (drag
  it, or focus it and use the arrow keys).

A shell has one view at a time: if the dock and the workspace's Terminal tab show the
same shell, the one you opened last shows it and the other offers **Show here**. The
shortcut is ignored while the terminal has focus, because those keys belong to the
shell; press **Ctrl+Shift+F6** first to leave the terminal.

The dock does not create a host shell: every dock shell runs inside the selected
workspace's executor with the same ownership checks, limits and redaction as the
Terminal tab. There is no instance-scoped shell that works without a workspace; that
and a separately authorized host-maintenance mode are tracked in issue #421 and need
an explicit security-boundary review. The Classic Dashboard has the same dock.

## Opening and re-attaching

Visiting the tab never starts a shell by itself. Choose **New session** to open one in
the workspace root. If the workspace already has running terminals, the tab lists them
with **Re-attach**; re-attaching replays the recent output it still holds. When earlier
output has already been dropped, the terminal says how many bytes were skipped instead
of showing an incomplete screen as if it were whole.

A workspace can hold only a limited number of live terminals at once. Opening one more
is refused with a message naming the limit; close a terminal you no longer need first.

## Keyboard

Keys typed into the terminal go to the shell, including **Tab** and **Escape**. Press
**Ctrl+Shift+F6** to move focus out of the terminal to its toolbar, then use Tab and
Shift+Tab to move through the page as usual.

The terminal follows the dashboard theme, including a switch between light, dark, and
system while it is open.

## Closing and limits

**Close** ends the shell and every process it started. The workspace and its files are
unchanged. A terminal also ends when it has been idle too long, when it reaches its
maximum lifetime, when the shell exits, or when the workspace stops. Its status pill
says which, and **New session** starts a fresh one.

While a terminal is running in an open tab, the workspace counts as active, so it is not
expired for idleness. It still ends at the workspace's maximum lifetime; the idle and
lifetime expiry the dashboard shows are never later than the workspace's own. If the
workspace is closed or expires, the terminal shows **No longer available** and stops
polling.

Terminals are not resumed. If the harness restarts, every open terminal ends and shows
**No longer available**; start a new session to continue. Use a background task (for
example `tasks_run` from an AI tool) for long-running work that must survive a restart.

## Terminal Hub

**Terminals** in the sidebar (`/dashboard/terminals`) is the Terminal Hub: it lists your
terminals across workspaces with their size, age, and idle expiry (on narrower screens
only the workspace, status and actions are shown). Ended terminals stay
listed briefly with their final status. Each row links to the workspace's Terminal tab,
**Open in dock** shows a running terminal in the dock (the tab already showing it, if
there is one), and **Close** ends a running terminal after a confirmation.

## Privacy and audit

Secret values that the harness injected into the workspace are redacted from terminal
output before it is kept or shown, the same as for agent command output. Redaction
matches exact values only, so avoid printing secrets in an encoded or partial form.
If a typed character only appears after the next key (for example `g` when a `ghp_…`
token is injected), that is redaction holding back text that could begin a secret
until the following bytes show it is not one.

The [audit log](/dashboard/audit) records only that a terminal was opened and how it
ended. What you type and what the shell prints are never written to the audit log.

## For operators

The live-terminal limit, idle timeout, maximum lifetime, and retained output size are
the `TERMINAL_*` runner settings in the
[environment-variable reference](/reference/environment-variables). Terminals are a
dashboard feature only; there is no MCP tool for them. For errors, see
[Troubleshooting](/troubleshooting#_22-dashboard-terminal-is-unavailable-or-no-longer-available).
