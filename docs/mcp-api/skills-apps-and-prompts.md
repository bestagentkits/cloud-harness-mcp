# Skills, apps and prompts

Part of the [MCP usage and tool semantics](../mcp-api.md).

## Skills over MCP extension

The Streamable HTTP `/mcp` root also serves the official
[Skills extension](https://modelcontextprotocol.io/extensions/skills)
(`io.modelcontextprotocol/skills`, SEP-2640), declared in the server
capabilities as written for protocol revision `2026-07-28` (`server/discover`).
It is a protocol surface beside the tools, not a tool: `tools/list` and the
`skills_list`, `skills_read`, and `skills_run` tools are unchanged. Local stdio
mode and `/mcp-gateway` do not advertise it.

Decisions that are easy to misread:

- **Scope.** The `/mcp` root serves only `built-in` skills and the
  authenticated principal's own enabled library skills (the `owner` tier),
  because its caller is a principal, not a workspace. The workspace-bound
  endpoint `/mcp/workspaces/<workspaceId>` additionally serves that one
  workspace's `workspace` tier (`.cloud-harness/skills`, where workspace
  toolkits are applied) and `repository` tier (`.agents/skills`,
  `.codex/skills`, `.claude/skills`), read from its checkout. Every call there
  re-checks that the workspace belongs to the caller and is `ACTIVE` with an
  unexpired lease, so access stops on the next call after a close or expiry; a
  missing, foreign, closed, failed, or expired workspace is the same `-32602`
  "workspace is not available", and reading does not extend the lease.
  Workspace-tier URIs are refused (`-32602`) on the root endpoint and on any
  other workspace's endpoint. Precedence follows the executor's resolver: a
  name present in several tiers is served at each tier-qualified URI. Within
  the `workspace` and `repository` tiers a skill is keyed by its directory
  name, which must equal its frontmatter `name` or the skill is not served;
  the highest-ranked root holding a skill directory of a name decides it, and
  if that copy cannot be served the name is not served from a lower-ranked
  root. Only the first 60 directories of each such root, by name, are
  considered. In the `built-in` and `owner` tiers, same-named skills with
  differing content are a conflict served under neither, as a launch would
  refuse it.
- **Methods.** `skills/list`, `skills/get`, and `resources/read`. Skills are
  discovered only through `skills/list`: `resources/list` and
  `resources/templates/list` answer empty so the declared `resources`
  capability is complete. The optional `resources/directory/read` is not
  implemented, so `directoryRead` is not declared.
- **Addressing.** `skill://cloud-harness/<tier>/<name>/<file>` for `built-in`
  and `owner`, `skill://cloud-harness/<tier>/<workspaceId>/<name>/<file>` for
  `workspace` and `repository`; a skill is addressed by its `SKILL.md` URI,
  and only the canonical encoding of a file this server listed is accepted.
- **Manifests.** Every entry carries the verbatim frontmatter and a complete
  per-file manifest (`uri`, `sha256:<hex>` digest, byte size) computed from the
  bytes on disk. Manifests are cached: an owner skill's for as long as its
  immutable bundle, a built-in skill's only while its directory and `SKILL.md`
  are unchanged and for a few seconds at most, so a listing can briefly lag an
  in-place edit of a nested built-in file. A read checks the bytes it returns
  against the manifest and rebuilds the manifest from disk on a mismatch; it
  never returns bytes that disagree with it. Workspace and repository content
  is mutable and repository-controlled, so it is never cached: each call
  hashes it afresh, and a read whose bytes differ from the manifest built in
  the same call fails as changed rather than returning them. Only the head of
  a `SKILL.md` (the 64 KiB frontmatter bound plus its fences) is parsed; the
  whole document is still hashed and served. A skill with a
  symlink, a special file, a file name that is not UTF-8, unusable frontmatter, more than 512
  files or 16 MiB, directories nested deeper than 32 levels, or a resource URI
  longer than 1024 characters is omitted rather than served partially.
- **Pages.** A `skills/list` page ends early, with a `nextCursor`, before its
  serialized entries outgrow a fixed byte bound, so a page of large manifests
  is split rather than refused.
- **Caching.** Results carry `ttlMs: 30000` and `cacheScope: "private"`,
  because the data is per-principal.
- **Errors.** An invalid, unknown, or unserved URI or cursor, and an
  unavailable bound workspace, are `-32602`; a file that changed since its
  manifest was computed is `-32603` asking the client to re-run `skills/get`;
  other runner or verification failures are `-32603` with a generic message.
- **Reading is not activation.** These methods reach only read-only runner
  operations. Loading, approving, and activating a skill is the host's
  decision, and running a script still goes through `skills_run` with its
  own digest pin and privilege grant; the extension's per-file digests are not
  a `skills_run` approval.

Executable owners:
[`apps/api/src/skills-extension.ts`](../../apps/api/src/skills-extension.ts),
[`apps/runner/src/skill-extension-service.ts`](../../apps/runner/src/skill-extension-service.ts),
[`packages/contracts/src/skills-extension.ts`](../../packages/contracts/src/skills-extension.ts),
and
[`test/integration/skills-extension-http.test.ts`](../../test/integration/skills-extension-http.test.ts).

## MCP Apps: workspace explorer

The remote Streamable HTTP endpoints (`/mcp` and `/mcp/workspaces/<workspaceId>`)
serve one [MCP Apps](https://github.com/modelcontextprotocol/ext-apps) view
(`io.modelcontextprotocol/ui`): a read-only inline explorer for one workspace's
files, Git changes, and managed tasks. Hosts that render MCP Apps (ChatGPT and
Claude, among others) show it inline; every other client gets the same
workspace summary as text and `structuredContent`. Local stdio mode and
`/mcp-gateway` serve neither the view nor its tool, and the gateway's five
meta-tools never proxy or render a downstream app.

Decisions that are easy to misread:

- **One render tool.** `workspace_show_ui` (read-only, idempotent, closed
  world) is the only tool whose `_meta.ui.resourceUri` names the view. It takes
  an optional `workspaceId`, an optional `repositoryId`, and an initial `view`
  (`files`, `git`, or `tasks`), and answers through the ordinary
  `workspace_status` operation, so a missing, foreign, closed, or expired
  workspace is refused exactly as `workspace_status` refuses it. Without a
  `workspaceId` it shows the endpoint's bound workspace on
  `/mcp/workspaces/<workspaceId>` and the active workspace on `/mcp`. Its
  result is the authorized `workspaceId`, the view, the requested
  `repositoryId` if any, and a fixed subset of the workspace record (status,
  ref, credential-free repository URL, network profile, lease times and
  warnings, and for a multi-repository workspace `primaryRepositoryId` and each
  repository's id, alias, ref, access, primary flag, and path). The workspace tools in `TOOL_SPECS` and their schemas are
  unchanged; the render tool is listed separately (`APP_TOOL_SPECS`) and pinned
  in the catalogue fixture.
- **Resource.** `ui://cloud-harness/workspace-explorer-v1.html`, MIME type
  `text/html;profile=mcp-app`, listed by `resources/list` and returned by
  `resources/read` without reaching the runner. It is one self-contained HTML
  document bundled with the server: inline script and styles, no remote asset,
  and empty `_meta.ui.csp` allowlists, so the host's restrictive default
  applies and the view has no network access of its own. That host-enforced
  policy is the view's CSP boundary: the document declares no Content Security
  Policy of its own, because hosts inject their own bridge scripts into it and
  a hash-pinned `script-src` would block them. A build-time check refuses a
  bundled script containing `</` or `<!--`, so nothing can break out of the
  inline script element. A breaking change
  publishes a new versioned URI rather than changing this one. On the remote
  endpoints the Skills extension owns the resource methods, so the view is
  listed and read ahead of skill URIs there; `resources/list` therefore lists
  this view and no skills.
- **Reads go through existing tools.** The view holds no token, credential, or
  signed URL. It asks the host to call `workspace_status`, `files_list`,
  `files_read`, `git_status`, `git_diff`, `tasks_list`, `tasks_status`, and
  `tasks_graph` (`WORKSPACE_EXPLORER_ALLOWED_TOOLS`) over the MCP Apps
  `postMessage` bridge, and nothing else: no execution, write, delete, Git
  transfer, lifecycle, or gateway call. Each call is an ordinary `tools/call`
  that names the rendered workspace explicitly and that the server authorizes
  against the session principal, exactly like a model's call, so a selection in
  the view is a hint, never a grant. The endpoint binding of
  `/mcp/workspaces/<workspaceId>` scopes only the Skills extension; it does not
  restrict these calls, which can reach any workspace the principal owns, as
  the model's own calls can. The allowlist is a property of the shipped view;
  the server's per-call authorization stays the boundary. `workspace_status`
  backs the view's **Refresh status** action, which rereads the header, the
  lease state, and the repository list.
- **Multi-repository workspaces.** The view lists the workspace's repositories
  and reads one at a time: `files_list`, `files_read`, `git_status`, and
  `git_diff` carry the selected `repositoryId` (the requested one, otherwise
  the primary repository), so the Files tab browses that checkout and the Git
  tab shows its status and diff, as [multi-repository
  workspaces](workspaces.md#multi-repository-workspaces) require. Task reads are
  workspace-wide and carry none. The render tool checks only the selector's
  shape; the runner validates it on every read, so an unknown repository shows
  the runner's `INVALID_INPUT` refusal in the panel. A single-repository
  workspace sends no selector unless one was requested.
- **Bounds.** The view requests paged reads and keeps a bounded amount in
  memory (`WORKSPACE_EXPLORER_LIMITS`): directory pages of 200 entries up to
  2,000, at most 2,000 listed changed paths, file and diff pages of 64 KiB up to 256 KiB of file preview and 512 KiB
  of diff text, at most 4,000 rendered diff lines, and 256 KiB of task output.
  A binary file's preview is withheld. Beyond a bound it says so and points to
  the tool that pages further.
- **Untrusted content.** File contents, names, diffs, task output, and server
  messages are rendered only as text nodes from a fixed element and attribute
  allowlist; the view never assigns markup, evaluates code, or follows links
  from content. It accepts bridge messages only from its host window. Git
  status paths that Git C-quotes are decoded before display; a path whose bytes
  are not valid UTF-8 is shown with replacement characters and cannot be
  opened, and an untracked path opens in the file preview, since Git has no
  diff for it.
- **States.** Connecting, waiting for the tool result, no MCP Apps host,
  expired lease, closed, unavailable, not found, and access denied are explicit
  views. A read that reports `EXPIRED` or a denial mid-session switches the
  whole view to that state; other read errors stay in their panel.

Executable owners:
[`packages/contracts/src/mcp-apps.ts`](../../packages/contracts/src/mcp-apps.ts),
[`apps/api/src/mcp-apps/`](../../apps/api/src/mcp-apps),
and
[`apps/api/test/mcp-apps-workspace-explorer.test.ts`](../../apps/api/test/mcp-apps-workspace-explorer.test.ts).

## Prompts and workspace context resources

The remote server offers four MCP prompts, defined with their argument
schemas in
[`packages/contracts/src/mcp-prompts.ts`](../../packages/contracts/src/mcp-prompts.ts):
`fix-issue` (`repositoryUrl`, `issue`, optional `ref`), `review-pr`
(`repositoryUrl`, `pullRequest`, optional `focus`), `ship-feature`
(`repositoryUrl`, `feature`, optional `ref`), and `multi-repo-change`
(`repositories`, two to ten HTTPS URLs, and `change`). A prompt returns fixed
workflow text around its validated arguments; it calls no tool, and malformed
arguments (a credential-bearing or non-HTTPS URL, a non-numeric issue, an
unknown argument) are refused. Prompts are listed under both tool profiles on
the remote endpoints. Local stdio and local HTTP servers do not advertise them,
because every prompt starts with `workspace_open`, which local mode refuses.

Three read-only resource templates expose workspace context without a tool
call:

| URI | Content |
| --- | --- |
| `cloudharness://workspaces/{workspaceId}/summary` | Lifecycle state, repository, ref, network profile, lease, and checkouts |
| `cloudharness://workspaces/{workspaceId}/git-status` | Branch, change counts, up to 200 changed paths, and staged and unstaged diff sizes of the primary repository |
| `cloudharness://workspaces/{workspaceId}/agents` | Up to 25 agents with ID, parent, profile, status, timestamps, and `terminalReasonCode` |

Each body is JSON (`application/json`), bounded by `CONTEXT_RESOURCE_LIMITS`,
and built from an allowlist of fields of `workspace_status`, `git_status`,
`git_diff`, and `agent_list`, read through the session's own principal-bound
runner call ([`apps/api/src/mcp-context-resources.ts`](../../apps/api/src/mcp-context-resources.ts)).
Every read checks the workspace first: a workspace the principal does not
own, an unknown one, and an unauthenticated session all answer the JSON-RPC
error `Resource not found` without further reads, and a malformed URI answers
`Invalid resource URI`. The templates are listed by `resources/templates/list`
on the servers that serve resources (the remote endpoints), next to the MCP
App `ui://` views in `resources/list`; local stdio mode advertises no
resources.
