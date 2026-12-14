---
title: Workspaces Dashboard
description: Monitoring and managing active Cloud Harness coding workspaces.
---

# Workspaces

The Workspaces panel lists all currently active and recently closed workspace environments associated with your identity.

## Workspace Management

- **Status Indicators:** View workspace lifecycle phase (`ready`, `busy`, `closed`, `error`).
- **TTL Countdown:** Inspect remaining wall-clock TTL and idle timer before automatic cleanup.
- **Resource Details:** Check memory limits, container status, and the effective network profile (`dependency-access` or `network-none`).
- **Force Close:** Immediately terminate a stuck container and permanently purge all temporary workspace files from the host disk.
- **Multi-repository workspaces:** A workspace opened over MCP with several repositories is titled by its primary repository and shows a repository count; search also matches its aliases. The detail view lists each repository's alias, checkout path, ref, and **Primary** or **Read-only** badge. The **Open Workspace** form opens one repository; use `workspace_open` with `repositories` for more.

## Opening Workspaces

Click **New workspace** on the Workspaces page to launch a new workspace. The wizard has
three steps (Repository, Skills and toolkits, Review):
- **Repository & Ref:** Enter an approved HTTPS Git repository and optional branch/tag.
- **Network Profile (optional):** Override the instance default from [Settings](/dashboard/settings) for this workspace. Choose **No network (air-gapped isolation)** when the workspace must have no egress; otherwise dependency access permits only public DNS and TCP 80/443.
- **Lifetime (optional):** Request a **Workspace lifetime** and an **Idle timeout** in whole minutes or hours. Leave them empty to use the instance defaults; the review step shows the idle timeout the runner grants, which is never longer than the lifetime. When the [lifecycle settings](/dashboard/settings#workspace-limits-lifecycle) are readable, the wizard shows the default and the maximum requestable lifetime, and it refuses a longer lifetime, or an idle timeout longer than the lifetime, before anything is sent. The runner still has the final say: it clamps a request to the instance ceiling. If it grants less than you asked for, the launch toast tells you. The hard deadline is fixed when the workspace opens, and renewing never extends it.
- **Skill Sets (optional):** Select the sets the workspace should resolve. Because the same skill name can exist at several tiers, a launch can produce a conflict; resolve each one with a radio choice, since launch stays disabled until every conflict has an override. See [Skills & Skill Sets](/dashboard/skills).
- **Toolkits (optional):** Add preset toolkits and ready licensed kits for your owner scope. A licensed kit without a licence token is shown as not ready. The review step asks the runner to check the selection before launch.

The wizard survives a reload of the tab: it reopens on the same step with the same
choices. A repository URL that contains credentials, a query or a fragment is refused and
never kept. If the launch answer is lost, pressing **Launch workspace** again sends the
same request key, so the harness opens at most one workspace for it; changing any field
starts a new request. **Cancel** discards the draft.
::: danger Data Purge on Close
Closing a workspace unmounts the Docker filesystem and recursively deletes the job directory. Ensure any necessary changes have been committed and pushed to origin before closing.
:::

## The workspace cockpit

Opening a workspace gives you a cockpit rather than a metadata page. The header carries
the repository, status, branch, network profile and remaining lease, with **Renew lease**
as the primary action, **Finalize workspace** beside it, and recover/close behind **More
actions**. Contextual sections follow: **Summary**, **Agents**, **Runtime**,
**Terminal**, **Files**, **Git**, **Automation**, **Deploy**, **Artifacts**, and
**Activity**.

- **Summary** shows health, observable state (branch, attributable repository items,
  capabilities, network posture) and a **Needs attention** panel for the reasons the
dashboard can read: a lease inside its threshold, a failed workspace, a quarantined
  network, or uncommitted work. Cost is shown only when the backend can support it, and
  reads "Not reported" otherwise.
- **Agents** lists the agents this workspace ran, with their hierarchy; see
  [Agents](/dashboard/agents).
- **Runtime** shows tasks (status, duration, exit code, dependencies, bounded output,
  cancel), the task dependency graph as accessible SVG with a table fallback, and
  sessions whose output is read-only and bounded. See [Runtime](#runtime).
- **Terminal** opens an interactive shell inside the workspace; see
  [Terminal](/dashboard/terminal).
- **Files** browses, edits, patches and deletes files. The editor loads the first
  64 KB of a file. For a larger file it shows how much was loaded, makes the editor
  read-only and hides **Save file**, so a save can never cut the file short; use
  **Apply text patch**, which edits the whole file on the server. A binary file, or
  one that is not valid UTF-8 text, opens read-only with a notice and no **Save
  file**, because its preview is not an exact copy and saving it would corrupt it;
  deleting it still works.
- **Git** keeps **Finalize** as the happy path and stays collapsed for everything else:
  branch, ahead/behind, staged/modified/untracked counts, the changed-file list, a
  bounded staged or unstaged diff, recent commits, worktrees, and advanced operations
  (fetch, fast-forward-only pull, checkout, branch, merge, rebase) that report conflicts
  in place instead of resolving them. Checkout, merge, rebase and worktree removal ask
  for confirmation first; fetch, pull and branch run directly.
- **Automation** groups hooks by the lifecycle event that runs them
  (`on_workspace_open`, `post_checkout`, `pre_commit`, `post_commit`, `manual`) beside an
  ordered pipeline, lists the resolved skills, and offers a guarded skill-script runner.
  Pick a skill and name one of its scripts (for example `run.sh`); the run is pinned to
  the skill digest shown in the list. Each run then asks you to approve it: the dialog
  names the skill, script and digest, and **Approve and run** grants that one run and
  executes it in a disposable helper container. The approval expires after about a
  minute and is used up by the run, even one that fails, so a later run asks again.
  **Cancel**, closing the dialog, leaving the tab, reloading or closing the page, or the
  Dashboard session ending rejects the approval so it does not wait on the Approvals page
  (a reject that cannot reach the server, for example after the session ended, leaves the
  approval to expire unused). If the skill changed
  since the list loaded, the run is refused; reload the tab and try again. When the run
  ends, its exit code, where it ran, the signal that stopped it on a timeout, and its
  bounded, redacted output appear below the
  form, including for a script that exits with an error. **Run hook** runs one hook from
  the repository manifest by name, after a confirmation, against the hook manifest digest
  the page rendered; a manifest that changed since is refused. A manual run does not
  activate the hook for its lifecycle event.
- **Deploy** lists repository-defined deployment targets with their last reported result,
  duration and failure detail; running one asks for confirmation because deployments act
  outside the sandbox.

The sections are contextual: they never appear as rail entries, because a workspace
capability is not a global destination.

## Repository explorer

A multi-repository workspace adds a **Repositories** panel to **Summary**. Each repository
shows its alias, `owner/name`, ref, checkout path, **Primary** or **Read-only** badges, its
branch, whether it has uncommitted changes, and how many commits are unpushed or behind
its upstream, with links that open its **Files**, **Git**, or **Terminal** view. The
dashboard reads this status from inside the executor, so it appears only while the
workspace is active. If a checkout cannot be read, that repository shows **Status
unavailable** rather than looking clean. A branch with no upstream shows **No upstream
branch** instead of "Nothing unpushed".

**Files**, **Git**, and **Terminal** show a **Repository** selector above the view, and
the choice stays in the address (`?repository=<alias>`), so links and reloads keep it:

- **Files** browses and edits inside the selected repository, or the workspace root
  when **Workspace root** is chosen.
- **Git** needs a repository: until you choose one it shows **Choose a repository**
  instead of defaulting to the primary. Every read and operation (fetch, pull,
  checkout, branch, merge, rebase, worktrees) acts on the selected repository.
- **Terminal** opens new sessions in `repos/<alias>`, and the re-attach list shows the
  directory of each session that did not start at the workspace root.
- **Finalize** commits one repository. In a multi-repository workspace the dialog asks
  which one, preselecting the repository of the current **Files**, **Git**, or
  **Terminal** view.

A single-repository workspace shows no selector and behaves exactly as before.

## Runtime

Tasks and sessions are volatile — they disappear when the workspace is reaped, unlike
retained artifacts. Task cancellation asks for confirmation, the dependency graph
renders state as text inside each node (never colour alone) and is keyboard-focusable,
and session output is fetched through a read-only, bounded call: the dashboard never
sends input to an agent's session. For an interactive shell, use the
[Terminal](/dashboard/terminal) section instead.

In the new dashboard, the Runtime tab shows the dependency graph above the task list,
and nothing polls: **Refresh** re-reads the tasks, sessions and graph together. Each task
also lists the tasks it depends on as a column. **Output** opens a task's bounded output
and puts the task in the address (`?task=`), so the view survives a reload; **Next
slice** reads the next part of a long output. You can open a named shell session, read
its output, and close it after a confirmation.

## Files, deploy and finalize in the new dashboard

- **Files** keeps the folder in `?path=` and the open file in `?file=`, so a link opens
  the same file. A save sends the file's last-read digest; if the file changed elsewhere
  you get a conflict dialog that keeps your edit and lets you review the latest version
  or copy your changes. Deleting a file asks for confirmation.
- **Git** keeps the staged/unstaged diff choice in `?staged=`; checkout and removing a
  worktree ask for confirmation.
- **Automation** runs a hook at a chosen stage or a skill script, each pinned to the
  digest you saw, so a changed hook or script is refused instead of run. A skill script
  waits for your approval in the run dialog, which shows the exact request the runner
  holds: skill, script, full content digest, the source it resolved from, the repository
  in a multi-repository workspace, and when the approval expires. **Approve and run**
  approves that grant and sends the same request once more with it; **Reject** rejects
  it, and **Cancel**, closing the dialog, leaving the tab, reloading or closing the page,
  or the Dashboard session ending rejects it too; when that reject cannot reach the server
  (for example after the session ended), the approval simply expires unused. The approval
  is never kept in the address or browser storage. The dialog says why a run did not
  happen: the approval expired or was already decided, the script is missing, or the
  skill changed since the list loaded (the list reloads). If the approval was recorded but
  the run's answer never arrived (a network or server error), it says the script may have
  run, so check the workspace before running it again. A script that ran and failed
  shows its exit code and output, and a note when the output was truncated.
- **Deploy** is a two-step wizard: choose a target, review it, then confirm the run.
  The chosen target survives a reload; the run output does not.
- **Finalize** keeps one request key across retries of the same commit, so a retry after
  a lost answer does not push twice. **Close** sends the workspace generation you saw.
