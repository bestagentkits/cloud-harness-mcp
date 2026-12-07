# ADR 0014: Defer Held Agent Edits to One Review Bundle at Finalize

- **Status:** Accepted
- **Date:** 2026-12-06
- **Related Issues:** Issue #788. It refines
  [ADR 0013](0013-agent-approval-park-and-resume.md) for file edits and
  reuses its approval store, digest, audit, events, sweeper and Dashboard
  decision. The gate, the executor restrictions and the runner-only authority
  in the [security model](../security-model.md) are unchanged.

## Context

Under ADR 0013 every held tool call asks the owner and parks the agent. For an
agent that needs several edits outside what the policy allows, the owner is
interrupted once per edit, and each approve costs a continuation that replays
the session. Most of the time the owner wants to look at the edits together,
once the agent is done.

## Decision

1. **What is deferred.** When the live gate decides `REQUIRE_APPROVAL` for a
   `files_write`, `files_write_batch` or `files_apply_patch` call of a preset
   agent's interactive run that does not ship, and the call would otherwise
   ask the owner, the broker stages it in a review bundle instead and the call
   is refused with `ACTION_DEFERRED`. The agent is not parked and carries on.
   A run admitted with `ship` or `remediate` never stages: it verifies,
   commits and pushes right after its agent, before a bundle could be decided
   and applied, so its held edits ask and park per call as in ADR 0013. A `DENY` (a hard
   deny, a preset-protected path such as a CI definition or a secret file, a
   dependency manifest under a preset), a command, a Git or GitHub operation,
   a delete, a move, a mission member's worktree call, and a call that a recipe
   or package plan would allow are never staged. Deferral is automatic, not an
   agent option, so no MCP tool schema changed.
2. **Where the bytes live.** Staged content is stored in the runner's state
   database (`agent_deferred_entries`), keyed by the runner-held interactive
   run id. Nothing the executor or an agent container mounts can read it, so a
   later build or test step never runs an unapproved change. Each path keeps
   its base hash (the file when first staged, or absent) and its staged
   content. A later edit of the same path applies on top of the staged
   content, with the tool's own `expectedSha256` and unique-`oldText` fences.
   The agent does not see staged edits on disk. A bundle holds at most the
   gate's per-action path bound and 8 MiB; beyond that, the call asks and
   parks per call as before. The bounds are checked before the checkout is
   read and again where the rows are written. Each row is written by
   compare-and-set on the entry it was computed from, so two concurrent calls
   on one path never lose an edit: the later one gets `CONFLICT`.
3. **One bundle at finalize.** When the agent succeeds, the interactive
   driver runs the live gate on each entry's own descriptor, then opens one
   agent approval for the bundle and holds the run as `WAITING_FOR_HUMAN`, in
   one savepoint. Its step key is `bundle:<runId>`, which no agent call's
   `agent:` key can match, and its digest is SHA-256 over the run id and every
   entry's path, base hash, content hash, gate input fingerprint and gate
   reason code, sorted by path. The fingerprint is the entry descriptor's
   (action class, repository and path), not the policy revision, as for a
   per-call approval: a policy change that still holds the path for the same
   reason code still lifts it. The approval records the strictest entry
   decision as its gate. The tools write regular files only, so there is no
   mode to bind. An entry the gate now denies fails the run as
   `APPROVAL_STALE`, and stored entries beyond the bundle bounds fail it as
   `BUNDLE_REQUEST_FAILED`; both discard the entries without asking.
   The feed shows one item with the entry count and line counts. The
   owner-only detail lists each path, whether it creates the file, and its
   added and removed lines, never content. A bundle is never rememberable.
4. **Only the owner decides.** The decision is the existing Dashboard BFF
   compare-and-set on the digest. No MCP tool and no agent call can approve or
   lift a bundle.
5. **Approve applies exactly the approved bytes, once.** The driver resumes
   the run and, before writing anything:
   - checks that approvals are still on (`APPROVALS_DISABLED` otherwise,
     with nothing spent);
   - checks that the workspace is still the generation the bundle was staged
     in;
   - checks that the stored entries still hash to the approved digest;
   - re-runs the live gate for every entry as a runner step. An `ALLOW`
     permits the entry; the approval lifts a hold only when the gate's input
     fingerprint and reason code are the ones bound into the digest; a `DENY`
     or a hold for another reason is drift. The gate (and, for a discretionary
     edit, the advisor) is consulted again rather than reusing the request-time
     answer, because every brokered step is admitted on a live decision;
   - checks that every file is still at its base, or already holds the staged
     bytes after a restart.
   Only then does it consume the approval (`APPROVED` to `CONSUMED`, before
   its deadline) and write all pending entries in one atomic
   `files_write_batch`, fenced by each existing file's base hash, with each
   file it creates marked `createOnly`. Any drift
   writes nothing, revokes the approval as stale and fails the run with
   `APPROVAL_STALE`; drift found after the approval was spent is audited with
   a `CONSUMED_` reason. An approval whose deadline passed before it could be
   spent fails the run with `APPROVAL_EXPIRED`. A write the executor refuses
   other than by a base or create-only conflict fails it with
   `BUNDLE_APPLY_FAILED`. A write
   that throws has an unknown outcome: the next pass observes the files again
   and writes only what is still missing. Asking for or applying a bundle is
   tried a bounded number of times, like the other driver steps; the run then
   fails as `BUNDLE_REQUEST_FAILED` when the owner was never asked, as
   `EFFECT_UNKNOWN` when the last write's outcome is unknown, and as
   `BUNDLE_APPLY_FAILED` otherwise, and an approval not yet spent is revoked
   as stale at once. A run that applied its bundle completes as
   if the agent had written the files.
6. **Deny, expiry and ending.** A deny discards the entries and fails the run
   with `APPROVAL_DENIED`. An expiry fails it with `APPROVAL_EXPIRED`, and a
   recreated workspace with `APPROVAL_STALE`. A run that ends any other way
   (agent failure, cancel, coding kill switch) has its pending bundle expired
   and its staged bytes dropped by the driver's reconcile pass. A workspace
   with an open bundle is kept alive like one with a parked agent.
7. **Kill switches.** `AGENT_APPROVAL_DEFER_ENABLED=false` stops staging: held
   edits ask and park per call again (ADR 0013), and bundles already staged
   are still decided. `AGENT_APPROVALS_ENABLED=false` stages nothing and fails
   a run that reaches finalize or apply with staged entries as
   `APPROVALS_DISABLED`, even after an approve.
   `AGENT_CODING_ENABLED=false` fails every run and so withdraws its bundle.

## Consequences

- The owner decides a run's held edits once, with every path and line count
  in view, and the agent never waits in between.
- The owner sees paths and added and removed line counts only, never the
  staged contents or a diff of them. Staged bytes stay in the runner's state
  database and no artifact carries them; an owner who needs to read a change
  denies the bundle and asks for it again under a policy that lets it run, or
  reviews it in the pull request of a later run.
- The agent works on a checkout without its own held edits. A later step that
  depends on them on disk (a test of the changed code) sees the old files; the
  agent is told so in the refusal.
- A conflict at apply is a refusal, never a merge: a file changed under the
  bundle fails the run as `APPROVAL_STALE`.
- A file that was absent at staging is written create-only, so the window
  between the observation just before the atomic write and the write itself
  is closed: a file created there (the agent has already finished; another
  writer such as a terminal or a background process in the workspace) makes
  the executor refuse the whole batch, nothing is written, and the run fails
  as `APPROVAL_STALE`. Existing files are fenced by their base hash. An
  executor started before `createOnly` existed runs an older worker that
  ignores the flag, so apply trusts a created entry only when the result
  echoes `createOnly: true` for it. Without the echo the write has already
  landed and may have replaced such a file: the run fails closed as
  `APPROVAL_STALE` before anything is committed, the step is recorded as
  applied with `CREATE_ONLY_UNVERIFIED`, and the approval is audited stale
  with that reason. Recreating the workspace's executor restores the fence.
- An agent's own `createOnly` is a staging fence too: a create-only entry for
  a path that holds a file on disk or an entry the run already staged is
  refused with `CONFLICT` when it is staged.
- Ship and remediation runs get no bundles: their held edits park the agent
  per call, and a runner step the gate holds (path check, commit, push) still
  fails closed.

## Executable owners

`apps/runner/src/agent-governance/deferred-bundle.ts`,
`apps/runner/src/agent-governance/action-broker.ts`,
`apps/runner/src/agent-governance/approval-service.ts`,
`apps/runner/src/interactive-coding.ts`,
`apps/runner/src/approval-feed/feed-sources.ts`,
`packages/contracts/src/approvals-api.ts`,
`apps/dashboard/src/features/approvals/`, and
`apps/runner/test/deferred-bundle.test.ts`.

## Amendment: bounded diff previews

The owner-only bundle detail now carries one line-diff preview per entry
(`ApprovalDiffPreviewSchema` in `packages/contracts/src/approvals-api.ts`),
replacing "never content" in decision 3 and the consequence above. The runner
builds one unified hunk per entry, redacts credential-shaped text across the
whole hunk before any cut, and cuts at a line boundary within a per-entry and
a per-bundle character budget. It withholds the preview, with a reason, for a
credential-like path, an entry whose base or staged text holds a private key
anywhere (a marker line, a base64-encoded PEM or PuTTY key, a PuTTY key file or a private JWK; a hunk inside a
key would show only body lines, and a bare key body with no marker cannot be
recognised), binary
content, a base it did not keep, or an exhausted budget. Lists, events and MCP
tools still never carry content, and the decision, digest and apply fences are
unchanged
([`bundle-diff-preview.ts`](../../apps/runner/src/agent-governance/bundle-diff-preview.ts)).
