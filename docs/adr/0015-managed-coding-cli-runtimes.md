# ADR 0015: Managed Codex CLI and Claude Code Runtimes

- **Status:** Accepted. Amended 2026-12-16 by the distribution change: decision
  5 installs into the trusted agent image, where decision 6 runs each session.
- **Date:** 2026-12-16
- **Related Issues:** Issue #397 (umbrella). It builds on the engine port and
  runtime registry described in [system architecture](../system-architecture.md)
  and coordinates with #416 (common lifecycle), #717 (account connections and
  admission), #682 (checkpoint handoff), #380 (model-inference OAuth, a separate
  scope) and #396 (Pi durable sessions). It follows the credential and egress
  rules of ADR 0016 (#717). Native subscription login is a deliberate,
  owner-opted extension of the [security model](../security-model.md)
  (decision 6b), not a change made silently.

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
5. **Distribution: pinned in the agent image first.** The first release
   installs the exact manifest versions of the official packages into the
   trusted agent image at build time, with lockfile integrity. It is the agent
   container, not a workspace executor, that runs a session and holds its
   native login (decision 6b), so the manifest's `distribution` is
   `agent-image`. Repository
   code and agent input can never choose an installer, package or URL. The
   tradeoff is that each upgrade rebuilds the image and running workspaces keep
   their old image. That tradeoff is acceptable because it reuses the
   existing image supply chain and never hot-swaps a binary under a session. A runner-managed,
   content-addressed per-version cache, mounted read-only, is the later target.
   It would be selected by an atomic desired-version pointer that applies to new
   sessions only. It needs its own review before it replaces image pinning.
6. **Credentials.** The runner's `CredentialBroker`, owned by #397, is the
   only component that resolves a runtime credential, after owner, workspace,
   runtime and policy checks. Auth status is derived from provider responses,
   never from stored bytes alone. Revocation applies to new runs at once. No
   credential is ever a Global Secret, so none is auto-inherited by new
   workspaces. None appears in MCP arguments, repository files, images, logs,
   events, audit payloads, browser storage or Dashboard responses; credential
   input is write-only.

   a. **API key (default mode).** The key stays in the runner-local encrypted
      model credential store and is referenced by `credentialId`, as in
      ADR 0016 section 1. The broker resolves it runner-side and hands it to the
      Model Gateway, which holds it. The CLI reaches the gateway with a
      run-scoped token that is not a provider key. The key never enters an
      agent container or a workspace executor.

   b. **Native subscription login is a second owner opt-in credential
      exception**, with the same rules as ADR 0016 section 1a. It is off by
      default and enabled per provider by the owner. Each connection gets one
      isolated provider credential home in runner-managed state, which the
      harness never reads, copies, exports or transfers. That home is mounted
      only into the agent container that runs the connection's own session. It
      never goes into a workspace executor, another connection's session, logs,
      traces, results, exports or the browser. Refresh is provider-managed. The risk is
      stated plainly: repository-controlled code running in that agent container
      can read the login for the session's lifetime, and the owner accepts that
      exposure by opting in. A `long-lived-token` that a CLI derives from a
      subscription login (for example `claude setup-token`) falls under this
      same exception and is never treated as an API key. The PR that ships this
      mode must update the exception in `docs/security-model.md` and the
      `AGENTS.md` safety-critical invariants in the same change, or it cannot
      ship.
7. **Session model.** The first adapters run bounded noninteractive runs
   only, mapping the CLI's machine-readable event stream onto the existing
   agent lifecycle, deadlines, output limits and cancellation. A run records
   the runtime id, the resolved CLI version, the adapter revision and the
   credential reference, and it never changes binary mid-run. After a runner
   crash the run is marked interrupted, and non-idempotent actions are never
   replayed. Native resume is a per-version capability flag and is off in
   every entry until proven.
8. **Network.** An API-key run reaches only the Model Gateway, with no
   direct provider egress. A native-login run gets a provider-host allowlisted
   egress profile under the same owner opt-in as decision 6b. That profile is
   attested per start like `dependency-access` and fails closed when the
   attestation is missing. It must be reviewed against
   `apps/runner/src/workspace-service.ts` before it ships. No raw `bridge`
   profile is ever selectable, and egress is never silently widened. Pi
   `agent_spawn` keeps its `network-none` and tool-proxy invariant unchanged.
9. **Safe upgrade and rollback.** A new upstream release is never promoted
   automatically. A watcher proposes a manifest change, the adapter contract
   tests and fixtures pinned to that CLI version must pass, and the owner
   canaries it on a chosen workspace. Promotion then edits the manifest and
   image. Rollback restores the previous manifest entry and image, which are
   kept until no session uses them.
10. **Feature flags default off.** Every managed runtime is off per instance
    until the operator enables it, and Pi stays the default engine.

## Delivery

This ADR shipped with the contracts and the manifest. Trusted package
distribution followed: the opt-in `INCLUDE_MANAGED_CLI_RUNTIMES` agent image
build argument (default `false`) installs the CLIs from
`docker/managed-cli-runtimes/package-lock.json`, runs `npm audit signatures`,
and smoke-checks `--version` against the manifest without network. The
runner's `assertManagedCliVersionSupported` guard is provided for the session
adapters, whose version probe calls it before a session starts.

Runtime credentials followed, runner-side only. `RuntimeAccountConnectionStore`
(`apps/runner/src/runtime-account-connection-store.ts`) keeps per-owner
`AccountConnection` records with no secret column; an API-key connection
references a credential in the existing encrypted model credential store, so
no new ciphertext or rekey path was added. `CredentialBroker`
(`apps/runner/src/credential-broker.ts`) resolves an API-key connection for the
Model Gateway as a redacted value, derives status only from provider checks,
refuses revoked, disabled and other owners' connections, and, only when the
per-runtime `nativeSubscriptionAuth` flag is on, produces and removes one
isolated credential home per connection. Organization credentials are refused
until member grants exist. Nothing wires the broker into an operation yet, so
no reachable behaviour or credential surface changes; the
`docs/security-model.md` and `AGENTS.md` exception for decision 6b lands with
the session adapters that mount the home.

The session adapters followed in two parts. The first registers `codex` and
`claude-code` as public runtime kinds behind default-off instance flags, widens
the stored runtime constraint (state schema v19), and runs API-key mode end to
end: the runner probes the CLI version in the agent image before admission, and
the agent container drives one noninteractive CLI turn whose model calls go
through a loopback relay to the Model Gateway and whose tool calls go through
an MCP bridge onto the existing proxy tool requests. Claude Code joined once
the Model Gateway routed the Anthropic Messages API (`/v1/messages`) with the
same lease, budget and ledger checks, and model profiles gained the `messages`
API mode.

The second part adds the per-run record of decision 7 and native-login mode.
Every managed CLI run stores its accepted CLI version, adapter revision,
credential mode and opaque connection id. Native-login mode is behind
default-off per-runtime owner flags. `agent_spawn.accountConnectionId` selects
the caller's own connection through the `CredentialBroker`. That connection's
home is mounted into that agent container only. The container reaches only the
provider's hosts through a per-agent allowlist proxy, attested at spawn and at
launch, which fails closed with `DEPENDENCY_EGRESS_UNAVAILABLE`. The decision
6b exception landed in `docs/security-model.md` and `AGENTS.md` in the same
change. ADR 0016's open questions stay open, so the flags stay off. #397 PR 5
added the Dashboard runtime accounts page, a Codex device-code sign-in in a
short-lived container bound to the same home and egress, and the read-only
`runtime_account_list` MCP tool. Claude Code sign-in (#863) is tracked; #864
added the launch-dialog engine and account choices and the per-run record on
the agent page. #397 PR 6 added the upstream watcher
(`scripts/check-managed-cli-updates.mjs` and a scheduled workflow that only
opens a tracking issue) and the upgrade canary and rollback procedure in
`docs/operations.md`, and checked the Codex provider hosts against the pinned
0.178.0 release source.

## Consequences

- No public contract or runtime behaviour changes until an adapter lands.
- Version ranges in the manifest are pins against the official packages at the
  time of writing, not a support claim, until the smoke test marks them verified.
- Image pinning costs a rebuild per upgrade, in exchange for no new
  distribution code path in the first release.
