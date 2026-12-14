# Installation, connection, and security

## Install the skill

Install from the public repository with the open agent-skills CLI:

```bash
npx skills add bestagentkits/cloud-harness-mcp --skill cloudharness
```

Choose the agent(s) and project/global scope when prompted. For a global,
non-interactive install into Claude Code and Codex:

```bash
npx skills add bestagentkits/cloud-harness-mcp --skill cloudharness \
  --global --agent claude-code codex --yes
```

Skill installation provides workflow guidance only. It does not authenticate or
connect an MCP client.

### Claude Code plugin marketplace

```bash
claude plugin marketplace add bestagentkits/cloud-harness-mcp
claude plugin install cloud-harness@bestagentkits
```

### OpenAI plugin marketplace

After the repository has been added to an available OpenAI marketplace:

```bash
codex plugin marketplace add bestagentkits/cloud-harness-mcp
codex plugin add cloud-harness@bestagentkits
```

Both plugin packages install the same skill guidance. They deliberately omit
credentials and a public MCP app registration; configure the private connection
separately below.

For a self-hosted endpoint that signs in through the Managed OAuth lane, the
narrower `cloud-harness-workspaces` plugin bundles the server connection too:

```bash
claude plugin install cloud-harness-workspaces@bestagentkits
```

It asks for the endpoint URL at install time (`user_config.mcpUrl`, required,
no default), stores no credential, and sends no header. Installing it grants
nothing: the endpoint still authenticates every call and enforces workspace
ownership, privilege grants, approvals, and secret handling. Owner-bearer and
API-key endpoints keep using the header setup below.

## MCP endpoint and bearer

An owner-bearer deployment uses an owner-controlled endpoint such as:

```text
https://<owner-bearer-hostname>/mcp
```

Direct clients must send the owner-provided bearer token. Keep it in a local
environment variable or client-private secret store:

```bash
export CLOUD_HARNESS_MCP_TOKEN="<owner-provided-token>"
```

Never put the token in a repository, prompt, skill, chat, URL, issue, command
argument, or shared client configuration.

On a self-hosted instance the operator can print the exact client configuration
with `cloudharness connect <claude|codex|cursor|gemini|chatgpt>` (add `--lane`
or `--url` to override the detected lane or host). It targets
`/mcp?profile=core`, refers to the token only as `CLOUD_HARNESS_MCP_TOKEN`, and
never prints a secret. `cloudharness doctor` diagnoses the instance (Docker
access, egress attestation, GitHub authorization, OAuth redirects, model
profiles and the effective `CLOUD_HARNESS_PROFILE`). When a tool answers
`FEATURE_DISABLED`, the feature's flag is off on that instance; a capability
profile or the flag itself is the operator's decision, so report it instead of
working around it.

### Codex

Add this to trusted user configuration:

```toml
[mcp_servers.cloud_harness]
url = "https://<owner-bearer-hostname>/mcp"
bearer_token_env_var = "CLOUD_HARNESS_MCP_TOKEN"
required = true
tool_timeout_sec = 300
default_tools_approval_mode = "writes"
```

Restart Codex and inspect `/mcp` or run `codex mcp list`.

### Claude Code

```bash
claude mcp add --transport http --scope user \
  --header "Authorization: Bearer $CLOUD_HARNESS_MCP_TOKEN" \
  cloud-harness https://<owner-bearer-hostname>/mcp
```

Inspect with `claude mcp get cloud-harness`, then confirm it in `/mcp`.

## MCP gateway surface

Cloud Harness also serves `/mcp-gateway`, a separate MCP endpoint that fronts
downstream MCP servers the operator registers in the dashboard. It is not part
of the coding-harness tool set: the workspace, file, execution, Git, and
artifact operations described by this skill are not available on it, and it is
not the endpoint you use to open a workspace.

- **Constant tool set.** It exposes exactly `search`, `inspect`, `execute`,
  `permissions`, and `status`. Downstream tools are never added to `tools/list`.
- **Progressive discovery.** `search` by intent, `inspect` one qualified
  `<server>.<tool>` name to read its real input schema, then `execute` with
  matching arguments. `permissions` reports the effective allow/deny decision
  and `status` reports server health. A mutating call is never retried.
- **Credentials.** A server header may reference an operator-managed global
  secret by name. The resolved value is never shown to the client, a result, a
  trace, or a log. Never try to print or exfiltrate a referenced secret.
- **Connection.** Use the same Access session or owner bearer token as `/mcp`.
  Point the client at `https://<your-cloud-harness-host>/mcp-gateway`. A
  static-header client uses the managed API-key lane instead: the same
  dashboard-managed key it uses for `/mcp`, at `/mcp-gateway` on the API-key
  host (for example `https://api.harness.zuey.me/mcp-gateway`).
- **Downstream OAuth.** A `streamable-http` server may authenticate with OAuth
  instead of a header. The owner connects it from the dashboard; the gateway
  stores the tokens encrypted and never returns them. This is Cloud Harness
  signing in *to* the downstream server and is unrelated to how your client
  signs in to Cloud Harness. A call that returns `AUTHORIZATION_REQUIRED`
  (not retryable) means the server needs Connect or Reauthorize: stop, tell
  the owner which server, and retry only after they confirm. Never ask the
  owner to paste a token or an authorization URL into the conversation.
- **Unsupported.** Downstream `stdio` servers and HTTP redirects are not
  supported.

## Marketplace compatibility

- The bundled skill is provider-neutral and can be packaged for Claude,
  ChatGPT, and Codex.
- Claude Code and Codex can use the private bearer-backed endpoint from local
  trusted configuration.
- A public hosted ChatGPT/Claude connector must use a supported per-user
  authorization flow. The owner deployment at `https://harness.zuey.me/mcp`
  uses Cloudflare Access Managed OAuth with allowlisted mutually trusted
  operators; it is not a hostile multi-tenant service.
- In ChatGPT, custom MCP connectors operate in **Developer Mode (Draft)** or
  **Workspace Published (Custom Connector)** mode. Draft apps execute only in
  standard 1-on-1 ChatGPT Web chats with Developer Mode enabled. Invocations
  rejected with `FORBIDDEN: This conversation does not support developer MCPs`
  indicate an unsupported conversation surface (e.g. Custom GPTs, Projects,
  Canvas, Mobile apps, or disabled Developer Mode); see the
  [ChatGPT Configuration Guide](https://docs.harness.agentkit.best/ai-tools/chatgpt.md)
  and [Troubleshooting Guide](https://docs.harness.agentkit.best/troubleshooting.md).
- Marketplace installation and marketplace review/publication are different
  states. Local validation does not prove an approved public listing.

## Intended trust model

Cloud Harness is for one authenticated owner or named mutually trusted
operators in one security domain, operating approved repositories. It is not
an anonymous service, shared tenant sandbox, or hostile multi-tenant boundary.
Rootful Docker and a shared kernel remain material trust limitations even
though the executor is constrained.

The trusted control plane owns ingress, authentication, repository validation,
Docker lifecycle, optional GitHub App brokering, state, and cleanup. Repository
content and user-supplied commands are untrusted execution input.

## Executor boundary

- Executors run non-root with a read-only root filesystem, dropped capabilities,
  `no-new-privileges`, resource limits, bounded output, and TTL cleanup.
- Only the repository workspace is writable.
- Default `networkProfile: "dependency-access"` grants GitHub-capable executor
  egress: public DNS and public TCP 80/443 only, through a Linux host with the
  dedicated bridge and an attested host firewall. It still permits exfiltration
  to public endpoints and increases SSRF, callback, and dependency-script risk;
  if attestation fails it fails closed (`DEPENDENCY_EGRESS_UNAVAILABLE`) and is
  never silently downgraded.
- `networkProfile: "network-none"` blocks all executor egress and is the
  per-workspace or instance-wide opt-out.
- The executor receives no Docker socket, host credential, GitHub App token,
  deployment secret, or arbitrary host mount. The single documented exception is
  an operator-owned GitHub runtime secret (`GH_TOKEN`/`GITHUB_TOKEN`) that the
  operator deliberately injects to authenticate the workspace `gh` CLI; treat
  any workspace carrying one as credential-bearing. Egress is the default, so
  repository-controlled code can exfiltrate it: prefer a fine-grained token
  scoped to the repositories the workspace needs, or keep the instance or the
  workspace on `network-none`.

## Repository and Git credential boundary

- Open only credential-free HTTPS repository URLs on owner-approved hosts.
- URL userinfo, private/link-local resolutions, and unsupported custom ports are
  rejected.
- Clone disables hooks, recursive submodules, redirects, tag downloads, and LFS
  smudging.
- Optional private GitHub access is brokered outside the executor with a
  short-lived repository-scoped token. The stored remote remains credential-free.
- A GitHub App is optional. Without one, the runner resolves an operator-supplied
  `GH_TOKEN`/`GITHUB_TOKEN` fallback (runner environment in owner-bearer mode, or
  the principal's global runtime secret) for `github_action` and private Git
  operations. A personal access token is not repository-scoped, so prefer an App
  or a fine-grained token where practical.
- For `github_action`, the runner mints the installation token with the scope the
  action family needs (`issues` or `pull_requests`), checks the permissions
  GitHub actually granted that token, and uses the fallback credential when the
  installation cannot satisfy the action. When no credential can, it fails with
  `GITHUB_PERMISSION_MISSING` (403), naming the missing scope and both remedies;
  a `403` from the helper is never retried.
- Members of `cloudflare-access` or `oidc` instances can connect their own GitHub
  user (Dashboard → Integrations → GitHub → GitHub user). While it is connected
  and the repository owner has an App installation that user can reach, that
  user's token is the credential (`credentialSource: github-user`). It is final:
  a refusal (including a read-only member's push or a SAML single-sign-on 403,
  reported as `GITHUB_PERMISSION_MISSING` naming the organization's SSO page)
  never switches to an App token, a secret, or the runner environment. If the
  owner has no installation the user can reach, no credential applies and
  `github_action` returns `REPOSITORY_OPERATION_NOT_AUTHORIZED`. When GitHub no
  longer accepts the saved authorization, credentialed Git and GitHub calls
  return `GITHUB_USER_AUTHORIZATION_REQUIRED` (not retryable, and a configured
  secret does not stand in): stop and ask the person to reconnect it, or
  disconnect it to return to the secret lane. Never ask for a token instead.
- Fetch, pull, and push use isolated transfer helpers. They do not require
  executor networking and do not expose the broker credential to repository code.

## Sensitive and personal data

Do not use the harness to collect or expose credentials, personal data, or data
the owner is not authorized to process. Avoid writing sensitive content to
repository memories or logs. If output unexpectedly contains a secret, stop,
redact the response, rotate the credential, and inspect the affected workspace
and logs before continuing.
