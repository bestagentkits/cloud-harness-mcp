---
title: Projects Dashboard
description: Projects, environments, one-call launch defaults and project knowledge in Cloud Harness MCP.
---

# Projects

A Project groups the environments, launch defaults, agent policy and knowledge
of one piece of work. The project page lists its environments and lets you
rename or delete the project.

## Launch defaults

Set **Launch defaults** on the project page so an agent can start work with one
call:

- `workspace_open({ projectId })` opens a workspace from the defaults.
- `agent_spawn({ projectId, prompt, proxyOperations, idempotencyKey })` opens
  such a workspace and starts an agent in it, with the project preset, model
  profile and ship recipe. The workspace keeps the project network profile when
  your instance runs agents on `dependency-access` workspaces, and opens with
  `network-none` otherwise.

The defaults are a JSON document. It can hold:

| Field | What it sets |
| --- | --- |
| `repositoryUrl` and `ref`, or `repositories` with `primaryRepositoryAlias` | One repository, or a multi-repository workspace. An entry with `access: "read-only"` stays read-only. |
| `environmentId` | An environment of this project whose secrets every project workspace receives. |
| `networkProfile` | `dependency-access` or `network-none`. |
| `skillSets`, `toolkits` | Skills from your library and agent toolkits to mount. |
| `preset`, `profileId` | The capability preset and the model profile for agents. |
| `ship` | The `verifyCommand` and `baseBranch` used by `ship-pr` agents. |
| `recipes` | Approved [task recipes](/dashboard/agent-policies) the project offers to preset agents, each `{ repository, name, manifestDigest }`. Tick them under **Task recipes** in the editor. |
| `knowledge` | Whether agents receive project knowledge (`inject`), its size limit (`maxBytes`, 512 to 32768 bytes) and whether runs leave suggestions (`suggestAfterRuns`). |

Saving checks the generation you loaded, so a change made elsewhere is never
overwritten. Leave the editor empty to clear every default.

**Pinning an environment is an authorization.** When you set or change
`environmentId`, the editor asks you to confirm that its secrets are injected
into every workspace opened from the project, including those agents open. The
confirmation is recorded in the audit log, and a launch without it fails.

**Task recipes narrow your approvals.** The editor lists the recipes you
approved under Agent policies; ticking one writes it with the manifest digest of
that approval. Listing recipes never approves one: it restricts which approved
recipes a project's preset agents run without asking. Saving fails if a listed recipe is no longer approved at that
digest. A preset agent launched from the project runs only the listed recipes of
its repository without asking, and only while your approval still pins the same
manifest. A revoked or re-approved recipe makes the launch fail until you save
the defaults again. For a repository with no recipe listed, your approvals
alone decide, as before.

**Calls can only narrow the defaults.** A caller may pick some of the project
repositories, make one read-only, choose `network-none`, open without the
environment (`omitProjectEnvironment: true`), ask for a narrower preset, or
name fewer task recipes (`recipes`). A different repository or environment,
`dependency-access` over `network-none`, a wider preset, or a recipe the project
does not list is refused. The preset is still checked against your
[agent policy](/dashboard/agent-policies).

Agents see your launchable projects in `workspace_capabilities`.

## Project knowledge

Agents of a workspace opened from a project receive the project's
[knowledge](/dashboard/knowledge) items (scope **Project**), then the knowledge
items of the workspace's repository (scope **Repository**), before their task. The block is size-limited, secrets are
redacted, and it is labelled as reference data: it never grants a permission
or overrides the task or your policy.

Newest items come first. If they do not all fit whole, the operator lists
`context-selection` in `DECISION_PLANE_PURPOSES`, and you stored a TypeSafe
key, the items are ranked by relevance to the agent's task, so the most
relevant ones fit within the size limit. Only the task, the repository's name and a short redacted text
per item are sent for that; item ids, repository owner and host stay on your
server. If ranking is off, fails, or hits the Decision Plane's per-owner rate
limit (120 calls a minute, shared with its other uses), agents get the
newest-first order.

## Knowledge suggestions

When an agent run in a project workspace fails, times out, hits a limit, is
interrupted, or succeeds after failing tool calls, it leaves a
**Knowledge suggestion** on the project page. A suggestion lists the run's
status and its failing tools; it never contains model output.

- **Save as knowledge** opens the suggestion for editing. Rewrite it into the
  fix or workaround, then save it as project knowledge for later agents. It is
  saved as a **Note**, so it stays apart from hand-written runbooks.
- **Dismiss** closes it.

Only you can accept a suggestion; agents cannot.

## Agent policies

Narrow the global agent policy for one project from the project page. See
[Agent Policies](/dashboard/agent-policies).
