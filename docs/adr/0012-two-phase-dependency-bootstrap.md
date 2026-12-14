# ADR 0012: Two-Phase Dependency Bootstrap for Agents on Dependency-Access Workspaces

- **Status:** Accepted
- **Date:** 2026-12-06
- **Related Issues:** Issue #776, under epic #772. It builds on the managed-agent
  runtime of [ADR 0006](0006-policy-governed-coding-agents.md) and
  [ADR 0007](0007-autonomous-pi-agents-and-missions.md). It does not relax
  [ADR 0001](0001-multi-tenant-isolation-and-haas-ladder.md) or the executor
  restrictions in the [security model](../security-model.md).

## Decision

`agent_spawn` no longer refuses a `dependency-access` workspace. Such a
workspace hosts agents through two phases, and an agent never gets network
access in either one:

1. **Install (phase one).** Before any model lease or agent container exists,
   the runner installs the checkout's npm lockfile once. The lockfile is
   admitted first: every entry must be a registry tarball with a sha512
   integrity from the default registry. `npm ci --ignore-scripts` then runs in
   a one-shot helper on the attested `dependency-access` path. The helper
   mounts only the checkout and receives no secret, token, env file, Docker
   socket, user tools or download cache. This is the lockfile installer that
   coding automations already use
   ([`install-executor.ts`](../../apps/runner/src/agent-governance/install-executor.ts)).
   The egress path is attested before anything else, so an unattested
   workspace fails with `DEPENDENCY_EGRESS_UNAVAILABLE` before the lockfile
   is read. A no-network helper, running as the executor user, copies
   `package.json` and `package-lock.json` into a staging directory beside the
   checkout; no workspace executor or agent sandbox mounts it, so the bytes
   npm reads cannot be swapped after their admission, and the runner never
   needs to read owner-only files the workspace tools wrote. The runner
   admits the staged lockfile, and npm runs in the stage with empty user and
   global npm configs, so the checkout's `.npmrc` and other files are not
   read; the install helper still checks the staged lockfile against the
   SHA-256 of the admitted bytes before and after `npm ci`. A checkout with
   an `npm-shrinkwrap.json` is refused, because npm would prefer it over the
   admitted lockfile.
2. **Run (phase two).** The runner hands the checkout to a network-disabled
   tool sandbox, `cloud-harness-ag-<workspace>`, and every tool call of every
   agent on that workspace runs there instead of in the networked executor
   ([`agent-tool-sandbox.ts`](../../apps/runner/src/agent-tool-sandbox.ts)).
   The sandbox is removed when the workspace's last active agent ends, and
   the next spawn creates it again.

Phase one runs at most once at a time per workspace. A spawn while another
agent of the workspace is running reuses the install in place rather than
rewriting `node_modules` under that agent's tool calls, and a spawn that
arrives during another spawn's install waits for it and reuses its result;
it installs itself only when that install failed. The reuse is recorded as
`skipped` with its reason.

`agent_spawn` gains `dependencyBootstrap`:

- `auto`, the default, installs when the checkout has a `package-lock.json`
  and skips the install when it has none;
- `lockfile` requires a lockfile and fails without one;
- `none` installs nothing.

`lockfile` on a `network-none` workspace is refused with `INVALID_INPUT`,
because that workspace has no egress to install from. A `network-none`
workspace never runs the bootstrap; its agents keep using its executor as
before.

The bootstrap never downgrades silently. An unattested egress path fails the
agent with `DEPENDENCY_EGRESS_UNAVAILABLE` and runs nothing. A refused
lockfile, a failed install, or a sandbox that Docker does not report as
`--network none` also fails the agent. Each failure happens before a lease is
issued, and the terminal reason starts with `dependency bootstrap failed`.
`auto` skips only a checkout that has no lockfile at all, or a multi-repository
workspace; it never skips a lockfile it refused. What the install did is
recorded as a `dependency_bootstrap` agent log event.

## Context

`dependency-access` is the shipped network default. Until now an agent needed a
separate `network-none` workspace, so the owner had to choose between a
workspace whose dependencies could be installed and one that could host an
agent. A clone without dependencies leaves an agent unable to build or test
the code it changes. The earlier answer was a hard `CONFLICT` at spawn.

An agent's tools could not simply run in the networked executor. The agent's
input is untrusted (repository content, issue text, tool output), so a
networked shell would let a prompt injection exfiltrate the checkout or a
runtime secret.

## Options considered

1. **Keep the `CONFLICT`.** It is safe, but every autonomous run pays for a
   second workspace and still has no dependencies.
2. **Run agent tools in the networked executor.** Rejected: an agent command
   would get egress and the operator-injected `GH_TOKEN`.
3. **Install, then switch the executor to `network-none`.** Rejected: the
   executor's network is fixed at creation, and switching it would change what
   the owner's own `exec_run`, tasks and terminals can reach behind their back.
4. **A separate network-disabled sandbox on the same checkout (chosen).** The
   owner's tools keep the profile they opened; the agent's tools get none.

## Threat model

What is protected: the owner's runtime secrets (including `GH_TOKEN`), other
repositories and hosts reachable over the network, and the networked executor
the owner keeps using.

| Threat | Control |
| --- | --- |
| A prompt-injected agent command reaches the network | Every agent tool call on a `dependency-access` workspace runs in the sandbox. The sandbox's `--network none` is fixed in code, never derived from the workspace profile. After start, the runner inspects the container and removes it unless Docker reports network mode `none`, labels for this instance, workspace, role and generation, and a running, unpaused state. Each proxy call re-checks the workspace generation and profile after it runs. |
| An agent command reads a runtime secret | The sandbox gets no env file. Its environment is the executor's fixed, non-secret list. |
| The install reaches a secret or runs repository code | Phase one gets only the checkout. `--ignore-scripts` keeps lifecycle scripts from running. Only registry tarballs with sha512 integrity are admitted. |
| The agent plants a binary or cache entry that the networked executor later runs | The user tools directory is mounted read-only in the sandbox. The shared download cache is replaced by a private tmpfs that dies with the container. |
| A silent fallback to the networked executor | No such path exists: any sandbox failure refuses the call (`UNAVAILABLE`). An unattested egress path fails the agent before any lease (`DEPENDENCY_EGRESS_UNAVAILABLE`). |
| Cleanup touches a container the workspace does not own | The sandbox is removed by its exact name, and only after its labels show this instance and workspace. A same-named foreign container is refused, never removed. The startup sweep removes every managed container that is not a workspace's executor, so a sandbox left by a crash is removed and recreated on first use. |
| A sandbox outlives a generation or a pause | Reuse requires the current generation label. Pausing the tree (a repository change or Git transfer) waits for an in-flight creation and removes the sandbox. Close and expiry remove it, and so does the end of the workspace's last active agent. |

Residual risks:

- The sandbox and the executor share the checkout, so a file an agent writes is
  repository-controlled content that the owner's networked commands may later
  run. That matches the existing model, which already permits arbitrary
  repository-controlled execution inside the executor. Review agent changes
  before running them with network access.
- The install fetches whatever the lockfile pins. Integrity hashes prevent
  tampering in transit, not a malicious published package. Scripts do not run
  at install time, but the installed code runs when a later command loads it,
  inside the network-disabled sandbox for agents.
- Phase one consumes manifests the agent may have written, since an earlier
  agent on the same workspace can edit `package.json` and the lockfile. The
  admission, `--ignore-scripts`, the staged copy, the empty npm configs and the
  shrinkwrap refusal bound what such edits can do to the install: they can
  pick other registry packages, not run code or redirect npm. A later install
  that the next spawn runs still fetches what those edited files pin.
- Agent commands on a `dependency-access` workspace see no runtime secrets. A
  workflow that relied on `gh` inside an agent command does not work there;
  publishing stays with the brokered Git tools.

## Consequences

- A `dependency-access` workspace runs two 1 GB containers while an agent works
  on it.
- A pause for a repository change or Git transfer removes the sandbox, which
  ends any agent tool call in flight. The next call recreates the sandbox.
- Only npm lockfiles are installed. Other ecosystems run with `none` or `auto`
  (which skips them) and can still be installed by the owner before spawning.
- No new terminal reason code: a bootstrap failure is classified from its
  reason text like any other launch failure.

## Evidence

- [`apps/runner/test/agent-dependency-bootstrap.test.ts`](../../apps/runner/test/agent-dependency-bootstrap.test.ts):
  fail-closed egress, install arguments, sandbox arguments, refused lockfiles,
  proxy routing, network mismatch, pause and close cleanup.
- [`apps/runner/test/agent-tool-sandbox.test.ts`](../../apps/runner/test/agent-tool-sandbox.test.ts):
  argument validation, reuse and recreation, label-scoped removal.
- [`apps/runner/test/agent-manager-dependency-bootstrap.test.ts`](../../apps/runner/test/agent-manager-dependency-bootstrap.test.ts):
  ordering before any lease, failure, cancellation, startup admission.
