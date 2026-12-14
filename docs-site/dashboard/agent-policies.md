---
title: Agent Policies
description: Decide what coding agents may do, per instance and per project, and test it before saving.
---

# Agent Policies

An agent policy decides whether an agent action is allowed, needs your
approval, or is denied. You write one **global** policy and, when a project
needs tighter rules, a **project** policy that narrows it.

::: info Policies are enforced on coding automations
A policy decides every action of a [coding automation](/dashboard/automations)
run (`AGENT_CODING_ENABLED`), using the same evaluator as the simulation.
Agents started outside a coding run are not governed by a policy; for them a
saved policy changes only what **Simulate an action** returns.
:::

- **Settings > Agent policies** (`/dashboard/settings/agent-policies`) edits the
  global policy and lists every project that has its own.
- **Project > Agent policies** (`/dashboard/projects/<id>/agent-policies`)
  edits one project's policy. Open a project and use **Agent policies** in the
  project summary.

Both pages are always reachable. Editing, checking and simulating need the
runner to run with `AGENT_POLICIES_ENABLED=true`; while it is off, the page
shows how to turn it on and the runner refuses every policy operation. See
[environment variables](/reference/environment-variables).

## What a policy controls

Every agent action has a class: **Read**, **Edit files**, **Run tests**,
**Local git**, **Publish branch**, **Open pull request**, **Network** and
**Install packages**. For each class the global policy sets:

- **Allowed**: whether agents may perform the class at all.
- **Hard deny**: always denied. Nothing, including a project or an advisor, can
  lift it.
- **Mandatory approval**: always waits for your approval.
- **Default effect**: **Allow**, **Require approval**, or **Advisor or
  approval**. With no advisor configured, **Advisor or approval** waits for
  your approval (see [Execution-risk advisor](#execution-risk-advisor)).
- **Projects may choose**: lets a project policy pick this class's effect. On a
  class with no default effect it saves **Require approval** as the default,
  which projects may then change.

The policy also sets the scope agents work in (repositories, branch prefixes
for publishing, paths, commands, packages, registries, network hosts and the
environment keys a command may set), per
run budgets, and how long an approval request stays open. Until you save a
global policy, a read-only default applies that allows only **Read**.

A command scope entry is a prefix match on the command's arguments, word by
word. `npm test` admits `npm test` and `npm test -- --watch`, but a bare
program name such as `git` admits every git subcommand, and `*` admits any
command.

**Environment keys** lists the variables an agent's command may set, such as
`CI` or `VITEST_*`. It can only narrow the platform list (`NODE_ENV`, `CI`,
`FORCE_COLOR`, `GOFLAGS`, `PYTEST_ADDOPTS` and `VITEST_*`); a global policy that
never set it uses that list, and an empty list allows none. The list also
covers assignments at the start of a shell command (`CI=1 npm test` sets
`CI`). Keys such as `PATH`, `NODE_OPTIONS`, `LD_*`, `GIT_*` or anything that
looks like a credential are refused whatever the list says, and a
`GOFLAGS` value may hold only build-tuning flags such as `-mod`, `-tags`,
`-count`, `-race` or `-v` (no `-ldflags`, `-gcflags`, `-toolexec` and the
like, and no quotes).

Some actions are denied whatever the policy says: access to credentials or the
Docker socket, network escalation, privilege escalation, and paths outside the
workspace.

## Capability presets

A capability preset is a named bundle of what agents may do. From narrowest to
widest:

| Preset | Admits |
| --- | --- |
| **Research** | Read the repository and run read-only commands (`grep`, `rg`, `cat` and similar). |
| **Safe coding** | Edit, build and test the checkout, and inspect it with local git. |
| **Ship pull requests** | Safe coding, plus the runner-owned verify, commit, `agent/` branch push and pull request. |
| **Full autonomy** | Ship pull requests, plus a fail-closed auto-merge that also needs the project's auto-merge opt-in. |

Choose a **Bound preset** at the top of the form, then **Apply preset rules**
to fill the class table from it. On the global page this writes an explicit
**Allow** default for each class the preset admits and lifts those classes
from the hard denies; scope, budgets, approvals and the advisor stay as you set
them. On a project page it restricts the project to the classes the preset and
the global policy both admit. Nothing is saved until you press **Save
policy**, and binding, raising or removing a preset is a weakening you confirm
there.

A bound preset is a ceiling, not a grant. Whatever the rules say, the runner
denies:

- a class the preset does not admit;
- a non-read-only command under **Research**, including a data-only program
  told to write a file, such as `sort -o`;
- a change to a dependency manifest of any ecosystem (such as
  `requirements.txt`, `go.mod` or `Cargo.toml`), which counts as **Install
  packages**;
- any change to a CI definition (such as `.github/`) or a secret file (such as
  `.env`, a private key, `kubeconfig` or Terraform state).

The protected-path rule applies under every preset, **Full autonomy**
included, even where your path scope would allow the file. That is deliberate:
an agent running under a preset cannot change the checks that judge its work,
or touch credentials. Make such changes yourself, or in a run without a
preset. A project preset can only be
at or below the global one. It is also the widest preset an interactive
`agent_spawn` may ask for; a caller can ask for a narrower one, never a wider
one. The **Effective policy** view shows the preset that applies.

Under **Ship pull requests** a caller can also pass `ship` to `agent_spawn`
with a verify command and a base branch. When the agent finishes, the runner
runs the verify command, commits the change, pushes a new `agent/preset-…`
branch and opens a pull request, each step decided by this policy and listed in
the run's receipts. Keep the verify command in the policy's command scope,
otherwise the spawn is refused. A step this policy holds for approval stops the
run instead of waiting, and a **Ship pull requests** run never merges.

When the operator turns on `AGENT_REMEDIATION_ENABLED`, a caller can pass
`remediate` with the id of that run to start a new run. It fixes failed checks
or requested changes on the same pull request. The runner re-runs the verify
command and updates the run's own `agent/preset-…` branch from the exact commit
it pushed there. If anyone else moved the branch, the update stops and nothing
is overwritten. Each pull request gets at most `AGENT_REMEDIATION_MAX_ATTEMPTS`
such runs. The update is its own action class, **Update own pull request
branch**, which **Ship pull requests** and **Full autonomy** admit. A policy
saved before this class existed does not allow it, so updates stay refused
until you activate the preset again and confirm the change. Narrowing the
policy while a run works refuses its update.

Under **Full autonomy** the run can also merge its own pull request, but only
in a project whose policy turns on **Auto-merge** (choose a merge method on the
project's policy; the global policy has no such setting). Turning it on is a
weakening you confirm like any other. Even then the runner merges only when
all of these hold:

- the base branch is protected and requires at least one status check;
- every required check passed on the exact commit it pushed;
- no review requests changes;
- the pull request has no conflict.

A required check that your branch protection binds to a GitHub App counts only
when that App reports it. Do not make the harness's GitHub App a bypass actor
of the branch protection or rulesets.

**Require an approving review** is on by default. The run then also waits for
someone other than the harness to approve the exact commit it pushed. Without
an approval it stops after about an hour with `MERGE_REVIEW_REQUIRED`.

Turning it off lets the agent merge code no human has read. The required checks
run code the agent wrote, so it can change a test or a build script to make
them pass. Turning it off is a weakening you confirm.

The review only protects you while the agent cannot approve as you. If the
project's workspaces have a `GH_TOKEN` or `GITHUB_TOKEN` runtime secret, the
agent can use it to approve its own pull request, so do not combine that secret
with **Auto-merge**. Without a GitHub App the pull request is opened with your
own token and GitHub does not let you approve it, so the run stops with
`MERGE_REVIEW_REQUIRED` unless another collaborator approves.

If anything is missing or cannot be read, the run stops with a `MERGE_` code
and the pull request stays open for you. When the base branch uses a merge
queue, the run ends with `MERGE_QUEUED` and the queue decides the merge. The
**Effective policy** view shows whether auto-merge is on and whether it needs
a review.

## Execution-risk advisor

The **Execution-risk advisor** section lets TypeSafe Jev clear routine
**Advisor or approval** actions so you are asked only about the risky ones. It
needs three things:

1. Your TypeSafe key, stored in [TypeSafe](/dashboard/typesafe).
2. The operator listing `execution-risk` in `DECISION_PLANE_PURPOSES` (see
   [environment variables](/reference/environment-variables)).
3. **Let the advisor clear Advisor or approval actions** ticked in the global
   policy.

The global page shows whether your TypeSafe key is configured, with a link to
manage it. Without all three, nothing is sent to TypeSafe. Every **Advisor or approval**
action then waits for you, or is denied if the policy enables the advisor and
its fallback is **Deny**.

Jev is asked only about an action that already passed every other check, and
it receives a summary of counts and categories, not your paths, commands,
branch or repository names. When a command declared as another class runs
`git push`, Jev is told it is a publish. It answers with a risk score and how
confident it is. The action runs without you only when the risk is below
**Escalate at risk** and the confidence is at least **Minimum confidence**.
Otherwise it waits for you, or is denied if the fallback is **Deny** and Jev
could not give a confident answer. A confident "this is risky" always waits
for you; it is never a deny.

An action that touches a CI or workflow file at the repository root (such as
`.github/`, `.gitlab-ci.yml`, `.circleci/`, `azure-pipelines.yml` or
`Jenkinsfile`) or a dependency manifest, lockfile or registry config at any
depth (such as `package.json`, `package-lock.json`, `.npmrc`, `poetry.lock` or
`go.mod`) is never left to Jev. Nothing is sent to TypeSafe, and the fallback
applies: the action waits for your approval, or is denied if the fallback is
**Deny**. The decision shows **Jev not consulted (CI or dependency files are
never sent to Jev)**. A CI change runs later with the repository's CI secrets
and a dependency change is a supply-chain change, so neither rests on a model's
answer.

::: info Asked at execution time, during coding runs
Jev is consulted when a coding automation run executes an **Advisor or
approval** action. With all three settings in place, each such action sends
TypeSafe one summary: the action class, whether the command runs `git push`,
whether a branch is named, counts of the paths touched by kind (tests,
dependency manifests, CI files, hidden files), the kind of program, its
argument count and a short digest, whether a network host is requested, the
package ecosystem when a package changes (one of eight known names, otherwise
`other`), the number of changed lines, and whether tests passed. The digest is
an unsalted, truncated SHA-256 of the command, so it is the same every time and
someone who guesses a short command could confirm it. **Simulate an action**
never calls Jev.
:::

**When the advisor cannot answer** decides what happens on a timeout, rate
limit, invalid or unsure answer, missing key, or a disabled purpose:
**Require approval** (the default) or **Deny**. The advisor can never lift a
hard deny, a mandatory approval or an unanalyzable command, and it never turns
an action into a deny on its own.

A project policy can turn the advisor off, lower the risk threshold, raise the
minimum confidence, or choose **Deny** as its fallback. It cannot turn the
advisor on or loosen it. Turning the advisor on or loosening it globally is a
weakening you confirm when you save.

## Project policies only narrow

A project policy can remove classes, add hard denies or mandatory approvals,
shorten scope lists, and lower budgets. Fields left empty inherit the global
value. It cannot allow anything the global policy does not: saving such a
policy is refused with the fields that widen it. The **Inheritance** table
shows the global value, the project setting and the effective result side by
side.

If a project is deleted while it still has a policy, the policy is marked
**orphaned**. Every action for that project is denied until you remove the
policy, and the effective-policy preview shows no permissions.

The global page lists the 1,000 most recently changed project policies and says
so when there are more; open a project to see a policy that is not listed.

## Editing and saving

Edit the policy in the form, or switch to **JSON** to edit the document
directly. Switching back to **Form** checks that the JSON parses and shows it
in the form; invalid JSON stays in the JSON view and is never sent.

**Check changes** asks the runner to validate the draft. It shows invalid
fields, refused widenings, changes that weaken the effective policy, a field by
field diff against the saved version, and the effective policy after the
change.

**Save policy** checks the draft again. When the change lets agents do more
than before, you confirm the listed weakenings first. Your confirmation covers
exactly that list and that operation: if another save or removal changes it
before yours lands, the page shows the current list and asks you to confirm
again. A change that weakens the policy in more ways than one confirmation can
show is refused; save it in smaller steps. If someone saved the
policy while you were editing, the page keeps your draft, reloads the saved
version, and asks you to check again.

## Simulating an action

**Simulate an action** describes one action (class, repository, branch,
command, paths, package or host, and any platform effects) and shows the
decision the runner would make: **Allow**, **Requires approval** or **Deny**,
with the reason code, the matched rules, the policy revisions used and a
fingerprint of the action. The simulation uses the same evaluator, policy
snapshot and advisor setting that a coding run uses, so its answer is
the decision execution starts from. The one difference is the advisor: when an
advisor is configured, an **Advisor or approval** action shows as **Requires
approval** with `ADVISOR_REQUIRED`, because the advisor answers only at
execution time. A simulation never sends anything to TypeSafe. At execution the
action becomes **Allow** only if the advisor answers that nothing needs to
change. When the policy enables the advisor but it is unavailable, the
simulation already shows the fallback and its reason, such as **Jev not
consulted (no TypeSafe key)**. A coding run's action receipts name the
Decision Plane id of each action Jev was consulted on.

Commands have two platform outcomes. A command that runs a container runtime or
a privilege tool such as `sudo` is denied, and no policy or approval can allow
it. A command the runner cannot read exactly **Requires approval** with
`PLATFORM_COMMAND_UNANALYZABLE`. The runner reads commands as argv and never
parses shell syntax: shell strings are never analysed; they always require
approval. That covers `sh -c`, `bash -c`, `eval`, `source` and inline
interpreter code such as `python -c` or `node -e`, whatever the string
contains, so run commands as argv when you can. A shell string that starts a
command with `docker` or `sudo` is still denied. Other examples are a program
name containing shell syntax, a `git -c` setting that could change what git
runs, and setting an environment variable other than `CI`, `NODE_ENV`,
`FORCE_COLOR`, `NO_COLOR`, `TZ`, `LANG`, `LC_ALL`, `DEBUG` or the npm settings
`loglevel`, `color`, `progress`, `fund`, `audit`, `update_notifier` and `yes`,
because variables such as `PAGER`, `EDITOR` or `npm_config_call` make a program
run another one. That approval is always required: an advisor or a project
rule cannot clear it. Ordinary commands such as `grep -r docker .`,
`command -v docker` or `vitest --environment node` are not affected. The gate
is a policy layer, not a sandbox: it does not model what a program you admit in
the command scope runs through its own arguments, so admit only programs you
trust there. The workspace container's restrictions are what contain them. A command
that runs `git push` is also judged as **Publish branch**, and the stricter
decision applies.
Tick **Evaluate the unsaved editor draft** to try a change before saving it.
A **Requires approval** answer links to [Approvals](/dashboard/approvals), where
a real action with that outcome would wait; a simulation creates no request.
Simulations are read-only and are not recorded in the audit log.

## History and rollback

Every save creates a new revision; old revisions are never changed. **History**
lists them with their notes. **Compare with current** shows the differences, and
**Roll back** creates a new revision with the older document. A rollback that
weakens the effective policy asks for confirmation. **Remove project policy**
returns the project to the global policy; its history stays.

## Task recipes

The global Agent policies page lists **Task recipes**: the `test`, `lint`,
`typecheck` and `build` commands found in a repository's `package.json` scripts
(run as `npm run <name>`) and `Makefile` (run as `make <name>`). A recipe appears
after an agent or the `task_recipe` tool lists or runs it, and starts as
**Suggested**: nothing runs without your approval.

Recipes are read from the repository's last commit. While `package.json`,
`.npmrc` or `Makefile` has uncommitted changes, listing or running recipes is
refused until the change is committed or discarded.

**Approve** shows the exact command, where it came from, the commit, the
manifest digest and what runs: the named script with its `pre` and `post`
scripts (and whether `.npmrc` is part of the approval), or the Makefile rules
of the target. An approved recipe lets agents and `task_recipe` run that
command even though the policy's command list does not include it. It replaces
only the command list: hard denies, the repository scope, mandatory approval
and a rule that makes tests need approval or the advisor still apply.

The approval does not cover the files those scripts call, such as source
files, test configs or `node_modules`. Pair recipes with a path scope that
keeps agents out of the files you rely on.

The approval covers the whole `scripts` object and `.npmrc`, or the whole
`Makefile`. When any of them changes, the recipe shows **Changed since
approval** and needs approval again; **No longer defined** means the repository
dropped it. **Revoke** removes an approval at once. A Makefile that includes
another file, or sits next to a `GNUmakefile` or `makefile`, offers no recipe,
and an `.npmrc` that is a link, too large or unreadable, or that sets a key
changing how scripts start (such as `script-shell`, `node-options`, `prefix`, a
workspace selection or `ignore-scripts=false`), offers no `package.json`
recipe. So does a key that could name such a setting in a form that is only
resolved when npm runs: a key with an environment reference such as `${CI}`,
a key with characters outside plain setting names, or a `[section]` header.
Quoted keys and `_` for `-` count as the setting they name. The commit shown is the workspace clone's: an agent may have made it,
so read the script text rather than trusting the commit.
Approving is possible only here, never through MCP. Approvals and revokes are
recorded in the [audit log](/dashboard/audit).

A project can offer approved recipes to the preset agents it launches: tick
them under **Task recipes** in the project's [launch defaults](/dashboard/projects).
Revoking or re-approving a recipe a project lists makes its next launch fail
until you save the project defaults again.
