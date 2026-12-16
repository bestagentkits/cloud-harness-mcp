---
title: Self-Hosting & Deployment
description: Deploying a private Cloud Harness MCP server on your own infrastructure.
---

# Self-Hosting & Deployment

Cloud Harness MCP is designed for straightforward self-hosting on any modern Linux VPS or cloud instance.

## Deployment Architectures

### 1. 1-Click Automated Deployment (Caddy / Cloudflare Tunnel)

For a modern, zero-fuss self-hosted deployment on standard Linux (Ubuntu 24.04 LTS):

```bash
# Single-command install with Let's Encrypt TLS (Caddy)
curl -fsSL https://raw.githubusercontent.com/bestagentkits/cloud-harness-mcp/main/scripts/install.sh | sudo bash
```

- **Caddy Ingress:** Automatically requests and renews Let's Encrypt TLS certificates, proxying traffic to the loopback ingress `127.0.0.1:3100`.
- **Cloudflare Tunnel:** Connects `cloudflared` directly to the `ingress` network, exposing zero host listening ports.
- **Management:** Uses the `cloudharness` CLI (`cloudharness status`, `cloudharness logs`, `cloudharness token`, `cloudharness doctor`, `cloudharness connect <client>`).

### Choose a capability profile

Instead of turning features on one flag at a time, set `CLOUD_HARNESS_PROFILE` in the env file the API and runner share:

| Profile | What it turns on by default |
|---|---|
| `minimal` (default) | Nothing beyond the core workspaces, files, git and exec. An instance that never sets the variable behaves exactly as before. |
| `standard` | Agent traces, notifications, packages, agent session persistence and Agent Events v2. |
| `autonomous` | Everything in `standard`, plus agent policies, automations, coding automations, approvals, autonomy, missions and the Decision Plane purposes `failure-classification`, `mcp-routing` and `execution-risk`. Every other purpose (`context-selection`, `supervision`, `test-selection`, `failure-diagnosis`) sends new data and must be listed in `DECISION_PLANE_PURPOSES` explicitly; an upgrade never turns one on (each purpose still needs a stored TypeSafe key). |

A profile only supplies defaults. Any flag you set yourself wins, so `AGENT_CODING_ENABLED=false` still switches coding automations off under `autonomous`, and turning off a prerequisite such as `AUTOMATIONS_ENABLED=false` also keeps the flags that depend on it off. A profile never changes the network profile, egress attestation, authentication, CSP or CSRF checks, and it does not configure managed agents, which still need their image, gateway and model profiles. The [configuration guide](https://github.com/bestagentkits/cloud-harness-mcp/blob/main/docs/configuration.md#deployment-capability-profiles) has the details.

### Check an instance with `doctor`

`cloudharness doctor` checks a running instance from inside the runner container: the effective profile and which flags it set, the runner configuration, Docker access, the dependency-access egress attestation, GitHub authorization, the authentication mode and OAuth redirect settings, and the agent model profiles. It exits non-zero when a check fails, and `--json` prints the report as JSON. It reports whether each secret is present and never prints a value. To print a client configuration for this instance, use `cloudharness connect <client>` ([Connecting MCP Clients](/connect#generate-a-client-configuration)).

### Keep the Codex and Claude Code CLIs current

The optional Codex and Claude Code engines run CLI versions pinned in the repository, and an instance never updates them by itself. A scheduled workflow in the repository opens a "Managed CLI update available" issue when npm has a newer stable release. Each upgrade then goes through a pull request whose CI builds the agent image with the new CLI and runs the compatibility checks, and it is canaried on one workspace before it merges. To roll back, turn the runtime flag off for an immediate stop, or revert the version bump and redeploy, which restores the previous CLI and its accepted version range together. The [operations guide](https://github.com/bestagentkits/cloud-harness-mcp/blob/main/docs/operations.md#managed-cli-upgrade-canary-and-rollback) has the full procedure.

### 2. Traditional NGINX Reverse Proxy Runbook

For custom infrastructure with existing NGINX setups:

1. **Bootstrap VPS:** Run `deploy/scripts/bootstrap-vps.sh` to install Docker, systemd unit, and permissions.
2. **Deploy Release:** Run `deploy/scripts/deploy-release.sh <git-sha>` to build and start production containers. The deploy runs as a host systemd unit (`cloud-harness-deploy-<sha>`), so a dropped SSH session does not interrupt it; follow it with `journalctl -fu cloud-harness-deploy-<sha>`.
3. **Canary Verification:** Run `scripts/deploy-canary.mjs` to execute an automated end-to-end workspace test against the newly deployed instance.

To use [webhook automations](/dashboard/automations) (GitHub, Linear, Jira, or a custom sender), set `AUTOMATIONS_ENABLED=true` for the API and runner. The release's nginx upgrade installs the `/integrations/webhooks/` route. If Cloudflare Access protects the hostname, add an Access bypass for that path only; the webhook signature is its authentication.

When you deploy from GitHub Actions (`.github/workflows/deploy.yml`), each merge to `main` deploys once. If that merge cuts a release, the Release workflow requests a second CI run for its version commit and production deploys the tagged commit once that run passes, so the reported server version matches the newest release tag. That adds one CI cycle before the merge reaches production. If the version commit's CI fails, the merge itself deploys instead; a flaky failure can be retried with `gh workflow run ci.yml --ref main` while the version commit is still the head of `main`.
