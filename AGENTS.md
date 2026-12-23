# Cloud Harness MCP collaborator guide

## Purpose and authority

Cloud Harness MCP is intentionally a private, single-owner remote coding
harness. Preserve that threat model: it permits arbitrary repository-controlled
execution inside a constrained executor, but it is not a hostile multi-tenant
sandbox.

Start with [`README.md`](README.md). Read the relevant document under `docs/`
before changing its boundary. Code, schemas, tests, manifests, and scripts own
WHAT and HOW; documentation owns WHY and WHERE. Point docs to executable owners
instead of copying behavior, defaults, command inventories, or configuration.

## Navigation

| Concern | Read first | Executable authority and evidence |
| --- | --- | --- |
| Trust model and isolation | [`docs/security-model.md`](docs/security-model.md) | `apps/api/src/request-security.ts`, `apps/runner/src/workspace-service.ts`, `test/integration/docker-sandbox.docker.test.ts` |
| Public MCP contract | [`docs/mcp-api.md`](docs/mcp-api.md) | `packages/contracts/src/`, `apps/api/src/mcp-server.ts`, `packages/contracts/test/`, `test/integration/` |
| MCP Events (webhook delivery) | [`docs/mcp-api/approvals-events-and-automations.md`](docs/mcp-api/approvals-events-and-automations.md), [`docs/security/events-and-automations.md`](docs/security/events-and-automations.md) | `packages/contracts/src/events-api.ts`, `apps/api/src/events/`, `apps/runner/src/event-outbox.ts`, `apps/runner/src/mcp-event-service.ts`, `test/integration/mcp-events-http.test.ts` |
| Agent execution policies | [`docs/adr/0006-policy-governed-coding-agents.md`](docs/adr/0006-policy-governed-coding-agents.md), [`docs/security/agent-policies.md`](docs/security/agent-policies.md) | `packages/contracts/src/agent-policy-api.ts`, `apps/runner/src/agent-governance/`, `apps/api/src/dashboard-policies-router.ts`, `apps/runner/test/gate-evaluator.test.ts` |
| API/runner boundary | [`docs/system-architecture.md`](docs/system-architecture.md) | `apps/api/src/`, `apps/runner/src/`, `compose*.yaml`, `scripts/verify-compose-boundaries.mjs` |
| Repository and executor behavior | [`docs/security/executor-and-repositories.md`](docs/security/executor-and-repositories.md) | `apps/runner/src/repository-policy.ts`, `worker/`, runner and Docker tests |
| Multi-repository workspaces | [`docs/mcp-api/workspaces.md`](docs/mcp-api/workspaces.md), [`docs/adr/0009-multi-repository-workspaces.md`](docs/adr/0009-multi-repository-workspaces.md) | `apps/runner/src/workspace-repositories.ts`, `apps/runner/src/workspace-service.ts`, `apps/runner/test/multi-repository-workspaces.test.ts` |
| Configuration | [`docs/configuration.md`](docs/configuration.md) | `.env.example`, `packages/contracts/src/config.ts`, `apps/api/src/config.ts`, `apps/runner/src/config.ts`, `compose*.yaml` |
| Development and verification | [`docs/development.md`](docs/development.md) | `package.json`, `.github/workflows/ci.yml`, tests |
| Deployment and recovery | [`docs/deployment.md`](docs/deployment.md), [`docs/operations.md`](docs/operations.md), [`docs/troubleshooting.md`](docs/troubleshooting.md) | `deploy/`, `compose.production.yaml`, `scripts/verify-production.mjs`, `scripts/deploy-canary.mjs` |
| Operator dashboard UI (legacy shell) | [`docs/design-guidelines.md`](docs/design-guidelines.md) | `apps/api/dashboard/`, `apps/api/src/dashboard-router.ts`, `apps/api/src/dashboard-assets.ts`, `apps/api/test/dashboard-ui-contract.test.ts` |
| Dashboard 2.0 (React app) | [`docs/adr/0005-dashboard-react-rewrite.md`](docs/adr/0005-dashboard-react-rewrite.md), [`docs/dashboard-parity-matrix.md`](docs/dashboard-parity-matrix.md), [`docs/design-guidelines.md`](docs/design-guidelines.md) | `apps/dashboard/`, `apps/api/src/dashboard-react-assets.ts` (manifest serving), `apps/api/src/dashboard-security.ts` (CSP), `apps/api/src/dashboard-router.ts` (BFF) |
| Official user docs & guides | `docs-site/` | `docs-site/`, `scripts/build-docs-reference.mjs`, `npm run docs:build` |
| Claude directory plugin | [`docs/claude-directory.md`](docs/claude-directory.md), [`docs/adr/0007-claude-directory-distribution.md`](docs/adr/0007-claude-directory-distribution.md) | `plugins/cloud-harness-workspaces/`, `packages/contracts/test/claude-directory-plugin.test.ts`, `apps/api/test/mcp-tool-annotations.test.ts`, `claude plugin validate --strict` |
| Agent skill & MCP tool guidance | [`.agents/skills/cloudharness/SKILL.md`](.agents/skills/cloudharness/SKILL.md) | `.agents/skills/cloudharness/`, `plugins/cloud-harness/`, `packages/contracts/test/cloudharness-skill-contract.test.ts`, `npm run plugin:sync` |

## Safety-critical invariants

- Keep the credential-free ingress proxy as the only host-published Compose
  service, bound to loopback. The API and runner must not publish host ports;
  the ingress must not receive secrets or join the control network.
- Keep Docker authority, job/state mounts, and optional GitHub App credentials
  confined to the runner. The API must not receive host mounts or the Docker
  socket. Executors must not receive control-plane credentials, and the harness
  must not push repository credentials into them. The single documented
  exception is an operator-created GitHub runtime secret (`GH_TOKEN` or
  `GITHUB_TOKEN`), which is an explicit owner opt-in for authenticating the
  workspace `gh` CLI and is recorded in
  `docs/security/tools-secrets-and-storage.md`.
- Native subscription login (ADR 0015 decision 6b, ADR 0016 section 1a) is the
  second owner opt-in credential exception. It is off by default, enabled per
  runtime (`AGENT_CODEX_NATIVE_LOGIN_ENABLED`,
  `AGENT_CLAUDE_CODE_NATIVE_LOGIN_ENABLED`), and only on a self-hosted
  instance once ADR 0016's open questions are closed for that provider and CLI
  version. The caller's own connection's home, resolved by the
  `CredentialBroker`, is mounted only into the agent container running that
  connection's session. It is never mounted into a workspace executor, tool
  sandbox, helper or another session, and never appears in logs, traces,
  results, run records or the browser. That container reaches only the
  provider's hosts, through its own attested allowlist proxy. The proxy fails
  closed with `DEPENDENCY_EGRESS_UNAVAILABLE` and never falls back to the
  gateway, `dependency-access` or a raw bridge. Repository code that runs in
  that agent container can read the login for the session's lifetime, and the
  owner accepts that exposure by opting in. Keep this bullet and the matching
  `docs/security/agent-engines-and-accounts.md` section in step.
- Preserve the executor restrictions and resource bounds owned by
  `apps/runner/src/workspace-service.ts`. `dependency-access` is the
  owner-approved shipped network default and `network-none` remains the isolation
  opt-out, per workspace or instance-wide; the executable owners and
  `docs/security/executor-and-repositories.md` own the resolution order, the per-start attestation
  requirement, and the fail-closed `DEPENDENCY_EGRESS_UNAVAILABLE` behaviour. No
  raw `bridge` profile is selectable, and egress is never a silent downgrade.
- Preserve credential-free HTTPS repository URLs, host/address validation, and
  constrained cloning. Private-clone credentials stay in the trusted broker
  and must never persist in the checkout, remote URL, logs, fixtures, or command
  output; the executor-environment exception is the operator-injected GitHub
  runtime secret named above.
- Treat the schemas and result envelope in `packages/contracts/src/` and the
  lifecycle, idempotency, restart, and truncation semantics in
  `docs/mcp-api.md` and the documents it indexes as public contracts. Change their source, tests, and user
  guidance together.
- Scope cleanup by the verified workspace identity, canonical job path, state
  record, and managed-container labels. Never recursively remove a jobs root or
  run broad Docker cleanup on a shared host.
- Never commit `.env` files, tokens, keys, databases, runtime state, private
  repository URLs, or user data. Do not claim live private-clone or production
  verification without owner-authorized, sanitized evidence.
- Treat bootstrap, deployment, rollback, production verification, and manual
  container or state recovery as live operations. Follow the owning runbook,
  resolve exact targets first, and do not perform them from an ordinary code
  task without explicit authorization.

## Dashboard frontend rules

[ADR 0005](docs/adr/0005-dashboard-react-rewrite.md) supersedes Issue #220's
"no framework" decision. Do not re-apply the old frontend-only rules to
`apps/dashboard`: React, TypeScript, the ADR's dependency allowlist,
self-hosted Geist fonts under `font-src 'self'`, and browser storage for
non-secret preferences and UI restore are allowed there. The legacy shell in
`apps/api/dashboard/` keeps its own rules and contract tests until cutover.

React (`apps/dashboard/`) is the only Dashboard that gets new work; the Classic
shell is a frozen rollback fallback, not a second product (ADR 0005,
"React-first freeze"; epic #551):

- Build every new Dashboard page, action or flow in React. Change Classic only
  to fix a critical security or data-integrity regression while the rollback
  window lasts, and never add a Classic page, module, route or action.
- A backend change with an operator-facing effect ships its React UI, tests and
  docs in the same PR, or names a tracked deferral issue with the reason in the
  PR and the [parity matrix](docs/dashboard-parity-matrix.md). MCP-only
  operations and anything that would reveal a secret get no artificial UI.
- `apps/dashboard/src/app/classic-parity.test.ts` fails when a Classic path, a
  legacy redirect target or a server-produced Dashboard link listed in its
  curated `SERVER_DEEP_LINKS` has no React route
  and no open port issue in matrix section 12.5, and when a ported path stays
  listed as Classic-only. Port a page by removing its entry there in the same
  PR.
- Do not change the default shell or delete Classic outside
  [#576](https://github.com/bestagentkits/cloud-harness-mcp/issues/576) and its
  release gates in ADR 0005.

Every security rule still applies to both shells: no `unsafe-inline`, no
`unsafe-eval`, no CDN or remote assets, no secret, API key, OAuth token,
terminal output or owner ID in browser storage or persisted caches, the BFF
session cookie and CSRF header on every mutation, Host/Origin checks, and
redacted principal-scoped projections. A UI affordance never grants a
capability. Replace a markup-coupled test with a behavioural test when its
page moves; never delete coverage. Track page ownership in the
[parity matrix](docs/dashboard-parity-matrix.md);
`apps/api/test/dashboard-pages.test.ts` fails when a legacy page has no section
2 row or a Classic file has no owner row.

## Deploy failure lessons

- A `Deploy production` failure at `deploy-canary.mjs` with
  `UND_ERR_CONNECT_TIMEOUT`/`ECONNREFUSED` right after `compose up` is usually
  a transient route gap in the freshly recreated container, not a release bug.
  Confirm from the host (`docker exec cloud-harness-mcp-ingress-1 node -e ...`
  TCP probe to the canary host) before changing code; the canary retries only
  its first side-effect-free `server/discover` call on transport errors. Never
  read or print the canary credentials file while diagnosing.
- The `curl ... port 3100` lines before the canary are the expected readiness
  wait loop, not the failure.
- `client_loop: send disconnect: Broken pipe` mid-build means the CI session
  dropped. Check the host with `systemctl status cloud-harness-deploy-<sha>`
  and its journal, not the CI log: the deploy runs as that systemd unit and
  keeps going. Never move the deploy back into the SSH/sudo session; sudo kills
  the process group before any rollback trap can run.
- The installed `/usr/local/sbin/cloud-harness-deploy` is the previous
  release's script, so a fix to `deploy-release.sh` protects only later
  deploys. Deploying an older commit never downgrades it
  (`/var/lib/cloud-harness/deploy-tooling-release`).
- A leftover `/var/lib/cloud-harness/deploy-in-progress` means a deploy was
  killed after stopping the release; `cloud-harness-deploy-recover.service`
  (boot) or the deploy unit's `ExecStopPost` rolls it back. Do not delete the
  marker by hand before reading its journal.
- A `Release` failure with `tag 'vX-beta.N' already exists` usually means a
  prerelease tag merged into `dev` lacks its
  `refs/notes/semantic-release-<tag>` channel note. The release config's
  verify step restores it and stops that run (opening a failing-release issue);
  the next run, after a new `dev` push or a re-run of that Release run,
  releases and closes the issue. If the
  error persists, check whether the tag is merged into the branch at all.
  Never delete or move a published release tag to get past it.
- `release.yml` always runs from `main` (it is a `workflow_run` workflow), so
  an edit to it on `dev` does not affect `dev` releases until it reaches
  `main`. Put release logic `dev` needs now in `.releaserc.json` or its scripts.

## Issue and PR coordination

Parallel contributors and agents coordinate through issue state, so keep it
current:

- Before starting an issue, check its labels, assignees, and linked PRs. Skip or
  coordinate on an issue already `in progress`, `in review`, or `done`.
- Assign yourself (or the requesting owner) and move the issue through exactly
  one status label at a time: `in progress` while implementing, `blocked` when
  waiting on an external decision or prerequisite (comment what blocks it),
  `in review` during isolated code review, `done` once the PR is open and green,
  and `shipped` only once its commit is on `main`
  (`git merge-base --is-ancestor <sha> origin/main`); a fix merged into `dev`
  stays `done` until a promotion carries it to `main`.
- `dev` is the integration branch (beta releases); `main` is the production
  branch and merging to it triggers `Deploy production`, so a merge to `main`
  is a live operation that needs owner authorization. Follow the branch and
  promotion rules in [`docs/development.md`](docs/development.md#branches-and-promotion):
  a change merged straight into `main` is merged back into `dev` the same day,
  so `dev` stays a superset of `main` and a fix can never be stranded on one side.
- When you find a related or duplicate issue, comment on it with a reference to
  the issue you are working on instead of duplicating work. File an unrelated
  defect you discover as its own issue rather than widening the current PR.

## Change workflow

1. Inspect the relevant document, executable owner, nearby tests, and current
   working tree. Preserve unrelated edits.
2. For defects, prove the failure and its boundary before changing behavior.
   Keep changes narrow and preserve public contracts unless the accepted scope
   intentionally changes them.
3. Run the narrowest relevant test first, then the applicable repository gate:
   - Normal code changes: `npm run verify`. On Windows or non-POSIX hosts, use
     targeted suites (`npm run test:unit`, `npm run test:integration`, `npm run lint`,
     `npm run typecheck`) as your baseline. POSIX-only tests skip on win32
     with a stated reason and are verified in Linux CI; the "Windows hosts"
     section of `docs/development.md` lists them and the failures still
     unexplained. Guard a new POSIX-only test the same way
     (`apps/runner/test/platform-support.ts`) and add it to that list. The nginx
     upgrade script refuses its test root when run as root, so in a root-only
     container run that suite as an unprivileged user instead of treating the
     failure as a regression.
   - Compose or network-boundary changes: `npm run verify:compose` and
     `npm run verify`.
   - Shell changes: run the syntax-check step owned by `.github/workflows/ci.yml`.
     It parses each tracked `*.sh` and `bin/` script separately, because
     `bash -n a.sh b.sh` would parse only `a.sh`.
   - Docker/executor changes: build with
     `docker compose --profile images build executor-image api runner`, then run
     `npm run test:docker` and `npm run test:e2e` when Docker and network access
     are available.
4. Do not weaken security checks, cleanup assertions, timeouts, or tests to make
   a gate pass. Report an unavailable prerequisite or pre-existing failure.
5. If you start watch processes or Compose services, check for an existing
   project process first, track what you start, and stop it when the task ends.

Use `npm ci` for a clean dependency install. The root `package.json` remains the
command authority; do not duplicate its full script list here. Do not run
`npm run verify:production` casually: it targets a live MCP endpoint, requires
owner credentials, and creates a disposable workspace.

Whenever shipping changes with user or operational impact (new features,
workflows, configuration keys, public contracts, troubleshooting steps, or use
cases), evaluate and update both internal docs (`docs/`) and the official docs
site (`docs-site/`). Keep user and operator guides in sync (such as
`docs-site/ai-tools/`, `docs-site/dashboard/`, `docs-site/reference/`, and
`docs-site/troubleshooting.md`), and run `npm run docs:reference` or
`npm run plugin:sync` if tool or contract surfaces changed.

Whenever MCP tool surfaces, schemas, capabilities, options, execution behaviors,
or workspace lifecycle features change or are added:

- Update `.agents/skills/cloudharness/SKILL.md` and the affected reference
  documents under `.agents/skills/cloudharness/references/` to keep agent tool
  usage guidance accurate and effective.
- Run `npm run plugin:sync` to ensure `.agents/skills/cloudharness/` and
  `plugins/cloud-harness/skills/cloudharness/` remain byte-identical.
- Verify skill contract compliance by running
  `npm test packages/contracts/test/cloudharness-skill-contract.test.ts` (or
  `npm run verify`).

## Issue coordination

Parallel contributors and agents coordinate through issue labels, so keep them
current on the issue you are working on and assign its owner:

- `in progress` while implementing, `blocked` while waiting on a dependency or
  decision (say what in a comment), `in review` while an isolated reviewer
  checks the change, `done` once the PR is open, and `shipped` once its
  commit is on `main` (a merge into `dev` alone is not `shipped`). Replace
  the previous state label rather than stacking them. The `released` label
  is applied by the release automation, not by hand.
- Before starting, check for an existing `in progress` owner or a duplicate
  issue. Comment on related or duplicate issues with a reference instead of
  doing the work twice.
- File a separate issue for an unrelated defect or hardening gap found along
  the way rather than widening the current PR, and resolve it instead of
  leaving it for later.

Keep plans and reports out of evergreen guidance, and do not add release notes
or governance files unless the repository contract requires them.
