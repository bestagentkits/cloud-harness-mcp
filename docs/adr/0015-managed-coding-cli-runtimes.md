# ADR 0015: Managed Codex CLI and Claude Code Runtimes

- **Status:** Accepted
- **Date:** 2026-12-16
- **Related Issues:** Issue #397 (umbrella). It builds on the engine port and
  runtime registry described in [system architecture](../system-architecture.md)
  and coordinates with #416 (common lifecycle), #717 (account connections and
  admission), #682 (checkpoint handoff), #380 (model-inference OAuth, a separate
  scope) and #396 (Pi durable sessions). The trust model in the
  [security model](../security-model.md) is unchanged.

## Context

Owners want the official Codex CLI and Claude Code as coding runtimes next to
Pi, installed once, connected once and run from any authorized workspace. The
upstream CLIs change flags, auth flows and event formats often, so the harness
needs pinned versions, a compatibility gate and a rollback path from the start,
not as later hardening. The runner already selects engines through one
registry (`apps/runner/src/agent-runtime-registry.ts`) behind a versioned
adapter port (`apps/runner/src/agent-runtime-adapter.ts`); a second adapter
system would split the control plane.

## Decision

1. **Owner decision on vendor terms.** On 2026-12-16 the owner confirmed the
   vendor-terms check for running Claude Code and Codex CLI as managed
   runtimes (recorded on #397). This ADR does not restate or interpret those
   terms. Each auth method is still enabled separately, only where the
   provider supports it for the deployment. A credentialed smoke test with
   owner-stored credentials has not run yet, and no runtime may be marked
   verified until it does.
2. **One registry, versioned adapters per CLI.** Each CLI is an engine adapter
   registered in the existing runtime registry against the existing port
   version (`AGENT_RUNTIME_ADAPTER_VERSION`). Each CLI also carries its own
   `adapterRevision`, bumped whenever its flags, output parser or event
   mapping change. The two numbers are independent: the port version guards the
   runner-adapter interface, the revision guards adapter-CLI compatibility. A
   third CLI needs one adapter, one manifest entry and its tests, not changes
   to the manager, workspace service, secret store or MCP schema.
3. **Compatibility manifest.** `apps/runner/managed-cli-runtimes.json`,
   validated by `ManagedCliRuntimeManifestSchema` in
   `packages/contracts/src/managed-cli-runtime.ts`, declares for each runtime
   the official npm package, the command, the distribution model, the
   supported half-open version range, the adapter revision, the port version,
   the capability flags and the verification state. Before any launch, the
   runner probes the installed version and refuses one outside the range,
   instead of running with undefined behaviour. `latest` and prereleases are
   never pinnable. An entry stays `unverified` until the owner smoke test, and
   the schema forbids an entry that is on by default.
4. **Public kinds follow adapters.** The managed ids (`codex`, `claude-code`)
   live in their own contract enum, not in `AgentRuntimeKindSchema`, because
   the registry refuses to start while a public kind has no adapter. A kind
   joins the public enum in the same change that registers its adapter. That
   change also adds a default-off instance flag, so `agent_spawn` refuses the
   kind with `NOT_SUPPORTED` through `AgentRuntimeRegistry.admit`, and it
   updates `docs/mcp-api.md`, the CloudHarness skill and the docs-site
   reference together.
5. **Distribution: pinned in the executor image first.** The first release
   installs the exact manifest versions of the official packages into the
   trusted executor image at build time, with lockfile integrity. Repository
   code and agent input can never choose an installer, package or URL. The
   tradeoff is that each upgrade rebuilds the image and running workspaces keep
   their old image. That tradeoff is acceptable because it reuses the
   existing image supply chain and never hot-swaps a binary under a session. A runner-managed,
   content-addressed per-version cache, mounted read-only, is the later target.
   It would be selected by an atomic desired-version pointer that applies to new
   sessions only. It needs its own review before it replaces image pinning.
6. **Credentials stay in the runner.** CLI credentials are a distinct
   principal-scoped record, sealed with the runner keyring
   (`SECRET_KEYRING_FILE`) under associated data naming the principal and the
   runtime. They are never Global Secrets, so they are never auto-inherited by
   new workspaces. They are never in MCP arguments, repository files, images,
   logs, events, audit payloads, browser storage or Dashboard responses (write-only
   input). The runner releases a credential only to one authorized run, after
   owner, workspace, runtime and policy checks, as an ephemeral file or
   environment entry in a run-scoped home that is removed when the run ends.
   Code running in the same sandbox during that run can read it. The security
   model states this, and the harness makes no claim of full credential
   isolation inside the executor. Auth status is derived from provider
   responses, never from stored bytes alone. Refresh follows only the
   provider-supported flow, serialized per credential. Revocation applies to
   new runs at once.
7. **Session model.** The first adapters run bounded noninteractive runs
   only, mapping the CLI's machine-readable event stream onto the existing
   agent lifecycle, deadlines, output limits and cancellation. A run records
   the runtime id, the resolved CLI version, the adapter revision and the
   credential reference, and it never changes binary mid-run. After a runner
   crash the run is marked interrupted, and non-idempotent actions are never
   replayed. Native resume is a per-version capability flag and is off in
   every entry until proven.
8. **Network.** A CLI run needs egress to its provider. It gets that through
   its adapter's own launch profile, chosen by capability. Pi `agent_spawn`
   keeps its `network-none` and tool-proxy invariant unchanged. Provider egress
   is not an anti-exfiltration boundary, and the security model documents it as
   such.
9. **Safe upgrade and rollback.** A new upstream release is never promoted
   automatically. A watcher proposes a manifest change, the adapter contract
   tests and fixtures pinned to that CLI version must pass, and the owner
   canaries it on a chosen workspace. Promotion then edits the manifest and
   image. Rollback restores the previous manifest entry and image, which are
   kept until no session uses them.
10. **Feature flags default off.** Every managed runtime is off per instance
    until the operator enables it, and Pi stays the default engine.

## Delivery

This ADR ships with the contracts and the manifest only. The remaining parts
of #397 are trusted package distribution, encrypted runtime credentials,
session adapters (public kinds plus flags), Dashboard and MCP surfaces, and the
upstream watcher with upgrade canary and rollback.

## Consequences

- No public contract or runtime behaviour changes until an adapter lands.
- Version ranges in the manifest are pins against the official packages at the
  time of writing, not a support claim, until the smoke test marks them verified.
- Image pinning costs a rebuild per upgrade, in exchange for no new
  distribution code path in the first release.
