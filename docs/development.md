# Development and testing

## Prerequisites

- Node.js 24 or newer and npm
- Docker Engine with Docker Compose v2 for image and sandbox tests
- Git

Install the lockfile exactly:

```bash
npm ci
```

The root [`package.json`](../package.json) owns the maintained commands. The
normal local quality gate is:

```bash
npm run verify
```

It runs lint, type checking, non-Docker tests, and a production build. Use the
narrowest relevant command while iterating:

```bash
npm run lint
npm run typecheck
npm run test:unit
npm run test:integration
npm test
npm run build
```

### Dashboard app

The React dashboard lives in the `@cloud-harness/dashboard` workspace
([`apps/dashboard/package.json`](../apps/dashboard/package.json) owns its
scripts). Root `build`, `typecheck`, `lint`, and `test` already include it. While
iterating:

```bash
npm run dev -w @cloud-harness/dashboard
npm run test -w @cloud-harness/dashboard
```

React is the only Dashboard that takes new work; the Classic shell in
`apps/api/dashboard/` is frozen except for critical security or data-integrity
fixes ([ADR 0005](adr/0005-dashboard-react-rewrite.md#react-first-freeze-2026-11-30)).
When you port a Classic page, remove its entry from `CLASSIC_ONLY_ROUTES` in
[`src/app/classic-parity.test.ts`](../apps/dashboard/src/app/classic-parity.test.ts)
and mark its row in [the parity matrix](dashboard-parity-matrix.md) in the same
PR. The test checks only the curated `SERVER_DEEP_LINKS` list, so when the
server starts producing a new Dashboard link, add it there in the same PR.

The Vite dev server proxies `/dashboard/api` to `DASHBOARD_DEV_API_ORIGIN`. The
Playwright suites in [`apps/dashboard/e2e/`](../apps/dashboard/e2e/) build the
API and dashboard, serve them through the real Express app with an offline
Access verifier, and answer runner-backed reads with `page.route` stubs (the
test server's runner is unreachable on purpose). They cover render, theme, CSP
and axe, the navigation transaction (A→B, A→B→C, repeated clicks, slow and
out-of-order answers, failed reads, reload, Back/Forward, a mutation that
navigation must not cancel), the 401/403/409/429/5xx states, keyboard-only use,
reduced motion and what may reach browser storage. Install the browser once:

```bash
npx -w @cloud-harness/dashboard playwright install chromium
npm run test:e2e:dashboard
```

Every navigation test runs an identity monitor
([`e2e/support.ts`](../apps/dashboard/e2e/support.ts)) that samples the document
title, the page heading, the page frame and the current sidebar entry on each
animation frame and DOM mutation, and fails on any sample where they disagree.
The navigation p95 test is a warm-chunk measurement: it clicks through fifteen
sidebar pages twice after hover prefetch has loaded their route chunks. Each
sample runs from the click event's `timeStamp` to the first animation frame
where the page frame, the sidebar entry, the `<h1>` and `document.title` all
show the target. The test prints the median and p95 and fails if p95 reaches
100 ms. A second test repeats the tour in a fresh page without hover, so every
route chunk loads on the click; it prints the same cold-chunk figures but has no
gate, and serves as the baseline for later performance work. Both measure the
shell commit, not the time for page data to arrive.

The `visual` Playwright project
([`e2e/visual.spec.ts`](../apps/dashboard/e2e/visual.spec.ts)) compares
full-page screenshots of the migrated pages in light and dark at three widths.
Font rendering differs by OS, so it runs only on Linux, like CI. After an
intended visual change, regenerate the baselines in the Playwright image whose
version matches `@playwright/test`. Run it from a separate clone, because
`npm ci` there installs Linux builds of native packages into `node_modules`:

```bash
docker run --rm --ipc=host -v "$PWD:/work" -w /work mcr.microsoft.com/playwright:v1.64.1-noble bash -lc 'npm ci && npm run pretest:e2e:dashboard && cd apps/dashboard && npx playwright test --project=visual --update-snapshots=all'
```

Review the changed images under `apps/dashboard/e2e/visual.spec.ts-snapshots/`
before committing them. A change to a page usually moves its baselines at every
width and theme, even ones still within the diff tolerance. Commit all of that
page's regenerated images, not only the ones that failed. The spec serves the
shell with a fixed server version, so the sidebar version label no longer moves
baselines on a release bump.

A few runner tests exercise mechanisms the production runner and executor only
have on Linux, and skip themselves elsewhere: the workspace and repository skill
tiers need `/proc/self/fd` (`skill-extension-workspace.test.ts`), the terminal
session kill needs procps `pkill -s` (`terminal-session-scripts.test.ts`), and
the non-UTF-8 file name case needs a file system that accepts such names. On
macOS they report as skipped; Linux CI runs them all.

The dashboard `build` script ends with
[`apps/dashboard/scripts/verify-build-output.mjs`](../apps/dashboard/scripts/verify-build-output.mjs),
so CI fails a build that breaks the shell contract or the gzip budget read from
the Vite manifest (initial JS, each route chunk under `src/routes/`, each other
lazy chunk, a larger allowance for an explicit allowlist of heavy lazy
libraries such as the terminal, and CSS), or that
ships fonts without their `OFL.txt` licence. The limits live in
[`build-output-check.mjs`](../apps/dashboard/scripts/build-output-check.mjs);
the API serves the same manifest through
[`apps/api/src/dashboard-react-assets.ts`](../apps/api/src/dashboard-react-assets.ts).

The GitHub App connection stores a per-flow nonce in an HttpOnly cookie with the
`__Host-` prefix, which requires the `Secure` attribute. Chrome and Firefox
accept it on `http://localhost`; Safari does not store `__Host-`/`Secure`
cookies on plain-HTTP `localhost`, so **Connect GitHub App** fails there with
"Finish the GitHub authorization in the browser that started it". Test the
GitHub binding flow in Chrome or Firefox, or behind HTTPS.

The root `package.json` `overrides` pin a single React 19 copy across the
workspace, because the docs site's VitePress dependencies would otherwise pull a
second React and break hooks in the dashboard. `npm run docs:build` still runs
in CI and tolerates the resulting peer warning.

### Portable shell fixtures

The shell-script suites (`test/deploy-release-runtime.test.ts`,
`test/upgrade-nginx-routes.test.ts`, `test/gh-helper-*.test.ts`,
`test/git-transfer-helper-lease.test.ts`, `test/setup-dependency-firewall.test.ts`
and `test/release-channel-notes.test.ts`) also run on macOS. Stubs that stand in
for host tools (`systemctl`, `sleep`, `docker`) must not depend on GNU-only
flags such as `sed -i`, which BSD `sed` reads differently. Run each fixture
script through `runFixture` in
[`test/fixture-process.ts`](../test/fixture-process.ts): it kills a script that
is still running after 30 s and fails the test with
`fixture script did not exit within 30 s`, instead of letting the suite hang.

### Windows hosts

The runner ships only as a Linux container, and local stdio mode is POSIX-only
by default.
Linux CI therefore runs every test. On a Windows host, tests that depend on
POSIX behavior skip, and each skip is guarded by a comment that states the
reason. A skipped test is a host limitation. A test that fails there is a
regression unless it appears below as unexplained.

| Skips on win32 | Reason |
| --- | --- |
| `apps/runner/test/skill-extension-workspace.test.ts` (whole file) | Workspace and repository skill tiers verify opened descriptors through `/proc/self/fd` |
| `apps/runner/test/package-builder.test.ts`: release tree verification and the three apply builds that verify a release | Symlinks, POSIX mode and execute bits, setuid and sticky bits, and FIFOs |
| `apps/runner/test/tree-digest.test.ts`: nested tree and multi-MiB file | Symlinks and POSIX mode bits |
| `apps/runner/test/runtime-credentials.test.ts`: tightening a widened native credential home to 0700 | POSIX mode bits; the broker skips its uid and mode checks on Windows |
| `apps/runner/test/runtime-credentials.test.ts`: handing only the mounted native home to the agent uid | Needs POSIX ownership and a root runner (only root can chown), so it also skips on non-root Linux; the production runner runs as root |
| `apps/runner/test/worker-close-check.test.ts`: newline worktree path | Windows file names cannot contain a newline |
| `apps/runner/test/worker-checkpoint.test.ts`, `apps/runner/test/workspace-emergency-checkpoint.test.ts`, `apps/runner/test/workspace-checkpoint-output-cap.test.ts` (whole files) | Symlink fixtures, `/dev/null` as the empty tree source, POSIX checkout paths in the helper volume, and a fake `docker` program started through its shebang |
| `apps/runner/test/skill-extension-service.test.ts`: file name that is not UTF-8 | NTFS stores file names as UTF-16, so such a name cannot be created |
| `apps/runner/test/files-move-worker.test.ts`: placeholder filled before the directory rename, and "keeps the file mode in the copy fallback" | The race guard for a directory move without overwrite (rename onto an exclusive placeholder directory) is POSIX-only; on win32 the worker renames straight onto the free name. The mode test checks POSIX mode bits |
| `apps/runner/test/files-move-worker.test.ts`: FIFO copy refusal | `mkfifo` and FIFOs are POSIX-only |
| `apps/runner/test/executor-file-reader.test.ts`: the copy script tests; `apps/runner/test/bounded-workspace-file-reader.test.ts`: FIFO and permission tests; `apps/runner/test/task-recipe-workspace.test.ts`: the three read-helper tests that run the copy script | The script runs through a POSIX `sh`, and the fixtures use `mkfifo` and POSIX mode bits |
| `apps/runner/test/docker-inspect-network.test.ts`, `apps/runner/test/docker-engine-output.test.ts` (whole files) | The fake `docker` on `PATH` is a POSIX shell script |
| `apps/runner/test/agent-dependency-bootstrap.test.ts`: the ten tests that start the agent sandbox | The sandbox bind-mounts runner paths, which must be absolute POSIX paths without a colon |
| `apps/runner/test/workspace-skill-sets.test.ts`: projected tree readable by the executor user | POSIX mode bits |
| `apps/agent-runtime/test/managed-cli-worker.test.ts`: the process-group check of the cancel test (the cancel itself still runs), and the test that a normal exit ends what the CLI left in its process group | Signalling a negative PID to end a process group is POSIX-only; on win32 the driver signals the CLI process alone |
| `apps/api/test/local/multi-local-workspace-backend.test.ts`: two `pwd` tests | The local backend runs commands through `cmd.exe` |
| `test/integration/mcp-local-multi-workspace.test.ts` (whole file) | The server refuses local mode on win32 unless `HARNESS_ALLOW_WIN32_STDIO=1` |
| `test/integration/dynamic-model-profiles.test.ts`: four TLS tests | They need `openssl` on PATH or pre-generated fixtures |
| `apps/model-gateway/test/model-gateway.test.ts`: the tests that start a fake TLS provider | They need `openssl` on PATH to generate the provider certificate |
| `test/deploy-release-runtime.test.ts`, `test/upgrade-nginx-routes.test.ts`, `apps/runner/test/terminal-session-scripts.test.ts`, `test/git-transfer-helper-lease.test.ts`, `test/gh-helper-*.test.ts`, `test/clone-helper-pin.test.ts` | POSIX shell scripts |
| `test/production-deploy-classify.test.ts`: the eight tests that run the release tip check and release CI request scripts | They run workflow scripts through `bash` with a POSIX `PATH` |

The remaining symlink fixtures in the runner and model gateway tests skip only when `symlink`
fails, so they run on a Windows host with Developer Mode or elevation. The
guards live in
[`apps/runner/test/platform-support.ts`](../apps/runner/test/platform-support.ts).
The nginx upgrade suite also refuses its test root when run as root, so in a
root-only container run it as an unprivileged user.

`apps/runner/test/terminal-dispatch.test.ts` and `apps/runner/test/mcp-event-service.test.ts`
also fail on Windows, but no POSIX dependency explains it yet. They are not
skipped. [#435](https://github.com/bestagentkits/cloud-harness-mcp/issues/435)
tracks the root cause.

### Running local stdio mode

After building packages with `npm run build`, you can test local stdio mode directly:

```bash
node apps/api/dist/index.js --transport stdio --workspace /path/to/test-folder
```

For the multi-root registry, pass `--workspace-config /abs/path/workspaces.yaml`
instead (add `--transport http` and `MCP_BEARER_TOKEN` for the local HTTP
endpoint). Its focused suites are
[`apps/api/test/local/`](../apps/api/test/local/) and
[`test/integration/mcp-local-multi-workspace.test.ts`](../test/integration/mcp-local-multi-workspace.test.ts).

## Skill and plugin packaging

The installable `cloudharness` skill is authored under
[`.agents/skills/cloudharness`](../.agents/skills/cloudharness/SKILL.md).
Claude and OpenAI plugins package a generated byte-identical copy. After editing
the skill, synchronize the package with:

```bash
npm run plugin:sync
```

The normal `npm run verify` gate checks the committed package without modifying
it and fails with the synchronization command when the copy is stale. The skill
contract test also checks operation coverage, examples, portability, plugin
parity, eval cases, and manifest versions. Automated releases update the
Claude/OpenAI plugin manifests and Claude marketplace entry together with the
runtime package versions.

## Docker-backed verification

Build the fixed executor and service images before Docker tests:

```bash
docker compose --profile images build executor-image api runner
npm run test:docker
npm run test:e2e
```

The durable agent engine e2e also needs an agent image built with the engine,
and skips without it:

```bash
docker build -f docker/agent.Dockerfile --build-arg INCLUDE_DURABLE_RUNTIME=true -t cloud-harness-agent-durable:local .
```

These tests create real containers and clone a public repository, so Docker
and network access are prerequisites. They verify the MCP workflow and selected
container boundaries; the current test files, not a hand-maintained checklist,
are the test authority:

- Contract and policy tests: [`packages/contracts/test`](../packages/contracts/test/)
  and [`apps`](../apps/)
- HTTP interoperability: [`test/integration`](../test/integration/)
- Docker and complete workflow: [`test`](../test/)
- CI order and trusted-event behavior:
  [`.github/workflows/ci.yml`](../.github/workflows/ci.yml)

CI runs the parts of `npm run verify` and the Dashboard Chromium suite as
parallel jobs, with the Vitest and Playwright suites sharded by file, and
starts `docker-integration` alongside them rather than after them. The
required `quality` check is an aggregate that passes only when every one of
those gates passed, so branch protection still covers the same work while a PR
waits for the slowest job instead of their sum. `docker-integration` builds
its images with a per-image BuildKit layer cache, except the executor image,
which installs unpinned `latest` tools and is always built fresh. Locally, `npm run verify`
remains the single gate.

After a failed Docker test, inspect managed leftovers without deleting
unrelated containers:

```bash
docker ps -a --filter label=cloud-harness.managed=true \
  --format 'table {{.ID}}\t{{.Names}}\t{{.Label "cloud-harness.workspace"}}'
```

Remove only an explicitly verified test container. Never use a broad container
cleanup command on a shared Docker host.

## Agent runtime benchmark

`npm run bench:agent-runtime` drives the real agent worker and Pi session
in-process against a scripted model and an in-memory proxy tool executor, and
prints p50/p95 timings, protocol bytes, tokens, tool effects, context size and
session storage for six scenarios. It measures the shipped one-shot runtime, the
same worker with session persistence, and the opt-in durable engine, the last two
behind the real runner state, continuation, effect-receipt and durable session
store code. It needs no Docker, network or credentials, so it also
runs inside `npm test`. `AGENT_RUNTIME_BENCHMARK_REPS` sets the repetitions
(default 20; the test timeout grows with them) and `AGENT_RUNTIME_BENCHMARK_OUT`
writes the JSON report. Every counter except byte and token sizes must match
across repetitions, so the benchmark keeps wall-clock timing out of them: the
durable engine's throttled partial-message commits, whose number depends on how
long a stream takes, are disabled there, and storage rows count only the commits
every run makes.

The live mode is opt-in (`RUN_AGENT_RUNTIME_BENCHMARK=live`) and never runs by
default. It spawns real agents through the MCP endpoint of a local Compose stack
on a real model profile, under a hard cumulative spend cap, and needs the local
owner bearer and an active profile. The persisted and durable runtimes need the
stack's session flags, and the durable one an agent image built with the durable
engine. Its environment is documented and validated
in [`live-driver.ts`](../test/benchmarks/agent-runtime/live-driver.ts). The
scenarios, fixtures and result shape are owned by
[`test/benchmarks/agent-runtime.bench.test.ts`](../test/benchmarks/agent-runtime.bench.test.ts);
the decision it supports is
[ADR 0010](adr/0010-agent-session-persistence.md).

## Multi-repository workspace benchmark

`npm run bench:multi-repository` measures
[multi-repository workspaces](mcp-api/workspaces.md#multi-repository-workspaces) for 1, 3
and 5 local fixture repositories: cold, cache-filling and warm (repository
cache) opens with the default and full-history clone, job tree disk usage,
runner RSS and heap deltas, `grep_search` on one checkout, with `scope: "all"`
and over the tree root, repository list and status, close, and the
`workspace_repositories` registry. It drives the real `WorkspaceService`,
`StateStore`, clone helper and harness worker. A host-side Docker shim in
[`test/benchmarks/multi-repository/`](../test/benchmarks/multi-repository/)
runs those helpers on the host instead of in containers, so the numbers exclude
container start, `docker exec` and executor sandbox overhead. It needs Git and
ripgrep but no Docker or network. It is gated by
`RUN_MULTI_REPOSITORY_BENCHMARK=true`, which the script sets, so `npm test`
skips it. `MULTI_REPOSITORY_BENCHMARK_ITERATIONS` sets the open iterations
(default 7) and `MULTI_REPOSITORY_BENCHMARK_OUT` writes the JSON report. The
suite is
[`test/benchmarks/multi-repository.bench.test.ts`](../test/benchmarks/multi-repository.bench.test.ts).
Recorded runs live in `plans/reports/` as `benchmark-*-multi-repository-workspaces.md`.

## Live provider checks

CI never calls TypeSafe. Two opt-in checks use the owner's TypeSafe key against
the real endpoint. Neither prints the key, the prompt state or any answer text:

- `npm run verify:typesafe` checks the response shape the parsers depend on
  ([`scripts/verify-typesafe.mjs`](../scripts/verify-typesafe.mjs)).
- The live execution-risk suite runs the real Jev provider behind a Decision
  Plane with the production call timeout and the real policy gate. It asserts
  only the gate's invariants and the latency budget, because the model's
  answers vary. With `JEV_LIVE_REPORT` set, it
  also writes a sanitized summary of the decisions, risks, latency and token
  counts. Export `TYPESAFE_API_KEY` from your secret store first rather than
  typing it on the command line:

  ```bash
  CLOUD_HARNESS_LIVE_JEV=1 JEV_LIVE_REPORT=./jev-live.json \
    npx vitest run apps/runner/test/execution-risk-advisor.live.test.ts
  ```

  Without `CLOUD_HARNESS_LIVE_JEV=1` the suite is skipped, so it never runs as
  part of `npm test`. On PowerShell, set the variables with `$env:NAME = '1'`
  first. Build `@cloud-harness/contracts` first if it has not been
  built yet.

## Local service development

Copy [`.env.example`](../.env.example) to `.env` and replace its placeholder
secrets. The API and runner can be watched separately with `npm run dev:api`
and `npm run dev:runner`, but the runner still needs its persistence paths,
Docker access, and matching service token. Compose is the more representative
topology:

```bash
docker compose --profile images build
docker compose up -d runner api ingress
docker compose ps
docker compose down
```

Do not leave watch processes or Compose stacks running after the task that
started them.

## Contribution boundary

This is a public MIT-licensed repository. Keep behavior changes in source and
tests; keep docs focused on decisions and navigation to executable owners.
Never add runtime `.env` files, tokens, private keys, deployment identities,
database contents, private repository URLs, or user data to commits or test
fixtures.

## Branches and promotion

`dev` is the integration branch: feature and fix pull requests target it, and
a successful push CI run there publishes a beta release when it carries a
releasable commit. `main` is the production branch: a successful push CI run
there publishes the stable release and deploys production (see [`docs/deployment.md`](deployment.md)). Two rules
keep a fix from being stranded on one side, as happened before
[#541](https://github.com/bestagentkits/cloud-harness-mcp/issues/541):

- **`dev` stays a superset of `main`.** A change merged straight into `main`
  (a hotfix, a release commit) is merged back into `dev` the same day with a
  merge commit, never a rebase. Keep `main`'s version files and `CHANGELOG.md`
  when they conflict; the next `dev` beta then counts from the latest stable tag.
- **Promote `dev` to `main` with a pull request.** Open a `dev` → `main` pull
  request once `dev` is green. Merging it is a production deployment, so only
  the owner merges it. Use a merge commit so both branches keep one history.

Check both directions before a promotion and before labelling an issue
`shipped`:

```bash
git fetch origin dev main
git rev-list --count origin/dev..origin/main   # must be 0: main has nothing dev lacks
git log --oneline --no-merges origin/main..origin/dev | grep -v 'chore(release)'   # what the promotion ships
git merge-base --is-ancestor <fix-sha> origin/main && echo shipped
```

A fix merged only into `dev` is `done` and `released on @beta`, not `shipped`.

## Automated releases

Conventional Commit messages determine release versions: `fix` and `perf`
produce patches, `feat` produces a minor version, and a `BREAKING CHANGE`
footer or `!` produces a major version. A successful push CI run on `dev`
creates a `-beta.N` GitHub release; a successful push CI run on `main` creates
the stable release. Pull-request runs never release. Only the branch tip is
released: when a CI run finishes after a newer commit landed, its Release run
skips with a notice, and the commit ships with the newer tip's release once
that tip passes CI.

The release workflow commits the generated [`CHANGELOG.md`](../CHANGELOG.md)
and synchronized workspace/runtime versions, then tags that metadata-only
release commit. CI proves the preceding source commit; the tag is derived from
that exact tested source plus the generated metadata. On `main`, Release then
dispatches CI for the release commit so production deploys the tagged tree
(see [`docs/deployment.md`](deployment.md)). Before enabling the first
automated release, create and protect `dev`, and either seed the intended
`v0.2.0` baseline tag or accept `1.0.0` as the first generated version. Branch
rules must allow the repository's `GITHUB_TOKEN` to write these generated
release commits.

semantic-release records each prerelease tag's channel in a per-tag git note
and pushes the tag before the note. A prerelease tag whose note never reached
the remote is invisible to the `dev` lane, which would recompute the same
version and fail with `tag ... already exists` on every run. The release
configuration therefore runs
[`scripts/repair-release-channel-notes.mjs`](../scripts/repair-release-channel-notes.mjs)
as its first verify step. semantic-release has already chosen the last release
by then, so a run that restores a note stops before committing anything, and
the next release run on that branch resumes at the next `-beta.N`. That next
run starts after the next push to the branch passes CI, or when the stopped
Release run is re-run while the branch tip is unchanged. The stopped run also
opens semantic-release's failing-release issue, which the next successful
release closes. The run that
lost the note never reached its publish step, so the repaired tag has no GitHub
release; its notes stay in `CHANGELOG.md` unless the owner creates that
prerelease by hand.

Release is a `workflow_run` workflow, so GitHub always runs the copy of
[`release.yml`](../.github/workflows/release.yml) on the default branch, `main`.
A change to that file reaches `dev` releases only after it lands on `main`;
release behaviour that `dev` must pick up at once belongs in
[`.releaserc.json`](../.releaserc.json) or the scripts it calls, which come
from the released commit's own checkout.
