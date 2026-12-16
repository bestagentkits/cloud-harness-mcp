---
title: Instance Settings
description: Instance-wide workspace defaults, workspace limits and lifecycle, network egress readiness, the credential-exfiltration tradeoff, MCP OAuth session lifetimes, and the TypeSafe integration key.
---

# Instance Settings

The Settings page (`/dashboard/settings`) owns the instance-wide defaults that apply to workspaces opened without an explicit override. It exposes the default executor network profile, the workspace quota and lifetimes, the MCP OAuth session lifetimes, and your TypeSafe integration key.

## Default Network Profile

A workspace opened without `networkProfile` resolves its posture in this order:

1. the `networkProfile` passed to `workspace_open`;
2. the default saved on this page;
3. the runner's `WORKSPACE_NETWORK_PROFILE` value, or the built-in default `dependency-access` when the variable is unset.

| Profile | Effect |
| :--- | :--- |
| `dependency-access` (built-in default) | Permits public DNS and TCP 80/443 through an attested Linux host firewall, so a workspace can reach the GitHub API and the bundled `gh` CLI. Loopback-to-host, Docker/control-plane, RFC 1918, link-local, and cloud-metadata ranges are blocked. |
| `network-none` | Blocks all executor egress. Use it to isolate a workspace or the whole instance. |

`dependency-access` is not an allowlist or DLP boundary: it still permits exfiltration to public endpoints. It fails closed with `DEPENDENCY_EGRESS_UNAVAILABLE` when the host firewall is not provisioned and is never silently downgraded to `network-none`.

The page shows the effective value and its source — **Set in this dashboard** when the value comes from this page, otherwise the runner default.

## Reset to the runner default

**Save** writes the selected value as the instance-wide default. **Reset to runner default** clears it, so `WORKSPACE_NETWORK_PROFILE` (or the built-in default) applies again. Neither action starts, stops, or changes a running workspace; the new default applies to workspaces opened afterwards.

## Egress readiness check

**Check egress readiness** runs an on-demand attestation of the managed bridge and host firewall and reports `Ready`, or `Not ready` with the probe's reason. Workspaces on `dependency-access` fail closed while readiness is not ready, because the runner also attests the profile before every executor start and quarantines a workspace whose network drifts.

## Credential warning

Dependency access grants outbound network access to repository-controlled code. Any credential injected into such a workspace — including a global `GH_TOKEN` or `GITHUB_TOKEN` runtime secret — can then be exfiltrated by a dependency, build script, or command you run. Managed agents' commands never receive it: on a dependency-access workspace they run in a network-disabled sandbox without runtime secrets. Prefer a fine-grained token scoped only to the repositories a workspace needs, or keep the instance default, or the individual workspace, on `network-none`. See [Secrets & Credentials](/dashboard/secrets) for the injection boundary.

## Upgrading an existing deployment

A deployment whose `.env` still pins `WORKSPACE_NETWORK_PROFILE` keeps that value: the environment default outranks the built-in one, so the shipped `dependency-access` default does not take effect until the operator clears the variable or saves a new default on this page. Before relying on egress by default:

1. Provision the host firewall with `deploy/scripts/setup-dependency-firewall.sh`.
2. Confirm **Egress readiness** on this page reports `Ready`.
3. Save `dependency-access` here, or edit the variable and restart the runner.

Enabling egress on a host without the firewall makes every dependency-access open fail with `DEPENDENCY_EGRESS_UNAVAILABLE` rather than silently downgrading. Provision the firewall, or select `network-none` and **Save** to keep opening workspaces without egress. **Reset to runner default** is not an opt-out: it clears the instance setting, so a host whose runner default is `dependency-access` goes back to requiring egress.

## Workspace limits & lifecycle

This panel changes the workspace quota and lifetimes without a redeploy. Each value resolves in this order: the override saved here, then the runner environment variable, then the built-in default. The panel shows the effective value, its source (**Dashboard override**, **Runner environment**, or **Built-in default**), the runner value a reset would restore, and the allowed range.

| Setting | Runner variable | Built-in default | What it decides |
| :--- | :--- | :--- | :--- |
| **Max active workspaces per principal** | `MAX_ACTIVE_WORKSPACES_PER_OWNER` | 3 | How many counted workspaces (`CREATING`, `ACTIVE`, `NETWORK_QUARANTINED`) one principal may hold. |
| **Idle timeout** | `WORKSPACE_IDLE_TTL_SECONDS` | 5 min | How long a workspace may go without workspace activity before it expires. `workspace_list`, `workspace_status`, and Dashboard polling do not count as activity. It is a default: `workspace_open` `idleTtlSeconds` may request another value, clamped to the workspace's granted lifetime. |
| **Default workspace lifetime** | `WORKSPACE_WALL_TTL_SECONDS` | 15 min | The hard deadline from creation that a workspace gets when `workspace_open` requests no `ttlSeconds`. Activity never extends it. The idle timeout may not exceed it. |
| **Maximum requestable lifetime** | `WORKSPACE_MAX_WALL_TTL_SECONDS` | the default lifetime | The ceiling a `workspace_open` `ttlSeconds` request is clamped to. It cannot be below the default lifetime; unset, callers cannot request more than the default. The Dashboard [open-workspace wizard](/dashboard/workspaces#opening-workspaces) shows it as the longest lifetime you can request. |
| **Recoverable grace before auto-close** | `WORKSPACE_RECOVERABLE_GRACE_SECONDS` | 60 min | How long an expired workspace stays recoverable with `workspace_recover` before the reaper may close it. |

The durations are edited in whole minutes. The exact ranges are in the panel; the overrides' bounds are owned by `packages/contracts/src/workspace-lifecycle.ts`.

**Not retroactive.** Idle timeout, lifetime, and grace are fixed on each workspace when it opens, so a change applies only to workspaces opened afterwards. The quota is checked at the next open, recover, or lease renew; lowering it below current usage blocks new opens but never closes an existing workspace.

**Auto-close keeps unsaved work.** An expired workspace is closed at about expiry + grace + one reaper interval (the panel shows the interval), but only if nothing would be lost. Running agents (until their time limit passes), uncommitted or untracked files in the workspace or any of its worktrees, stashes, or commits that are not on any remote keep it recoverable (commits sent with `git_push` count as on the remote; Git-ignored files are not checked and are deleted with the workspace); its `error` then starts with `auto-close deferred:` and the panel counts it under **Retained by auto-close**. Recover and push or export the work, then close it with `workspace_close`. A grace of 0 closes clean expired workspaces on the next reaper pass, so saving it requires ticking the acknowledgement.

**Capacity.** The panel shows your own counted and recoverable workspaces. Each executor is capped at 1 GiB of memory, one CPU, and 256 pids. These are ceilings, not reservations, and they multiply with every concurrent workspace, so size the host before raising the quota.

**Save lifecycle settings** sends only the fields you changed; **Reset to runner values** clears every override. If someone else saved the panel after you loaded it, the save is refused; reload and try again. Changes apply to the whole instance and are recorded in the [Audit log](/dashboard/audit) as `settings.workspace_lifecycle.changed`. These settings are separate from the MCP OAuth session lifetime below and from agent task TTLs, and no MCP tool can read or change them.

## MCP OAuth sessions

This panel controls how long an MCP client on the Managed OAuth lane, such as ChatGPT or Claude, stays signed in after one browser login. It manages two values of the Cloudflare Access application that protects `/mcp`:

| Setting | What it decides |
| :--- | :--- |
| **Stay signed in** / **Grant duration** | The OAuth grant (refresh) session: how long a client keeps working before it must sign in interactively again. **Stay signed in** uses the provider maximum, 30 days by default. Turn it off to pick a 1-, 7-, or 14-day preset or a custom number of hours. |
| **Advanced → Access-token lifetime** | How long each access token lasts, 1–60 minutes, default 15. Every silent refresh re-checks your Access policy, so revoking someone takes effect at their next refresh. A longer token does not reduce sign-ins; it only delays that re-check. |

The browser session for this dashboard is a separate Access setting and is not changed here.

The panel always shows what Cloudflare reports, not what was last typed:

- **Grant duration (effective)** and **Access-token lifetime (effective)** come from the provider read-back.
- **Management** is one of: not managed (no provider integration), set outside Cloud Harness and left unchanged, managed by Cloud Harness, or changed outside Cloud Harness since the last save.
- **Last provider sync** shows when Cloud Harness last read Cloudflare, and the failure reason if it could not.
- A warning explains why the panel is read-only when it is.

**Save OAuth settings** writes both values and reports success only after Cloudflare confirms them. If the configuration changed in Cloudflare after the page loaded, the save is refused; use **Reload from provider** and review. Saves apply to the whole instance and are recorded in the [Audit log](/dashboard/audit) as `settings.oauth_grant.changed`. Whether a new duration also applies to grants Cloudflare has already issued is decided by Cloudflare.

On a new install whose grant duration was never set, Cloud Harness applies the provider maximum at startup; **Management** then says the default was applied automatically at first start. It never overwrites a value someone already set in Cloudflare, including an access-token lifetime outside 1–60 minutes; instead the panel offers **Adopt default** to switch to the provider maximum with 15-minute tokens.

The panel is read-only, with the reason shown, when no integration is configured, the integration is read-only, Managed OAuth is off for the application, or the application uses SCIM provisioning or is not self-hosted. In those cases change the values in Cloudflare Zero Trust under **Advanced settings → Managed OAuth**. Operators enable the integration with the runner-only `CLOUDFLARE_ACCESS_*` API variables in the [environment-variable reference](/reference/environment-variables), using a Cloudflare API token limited to one account with **Access: Apps and Policies Write** (or **Read** for a read-only panel). The token never reaches the API, the browser, or a workspace. For sync errors, see [Troubleshooting](/troubleshooting#_21-mcp-oauth-sessions-panel-is-read-only-or-shows-a-sync-error).

### Allowed redirect URIs

An MCP client registers itself with the Access application before its first sign-in, and Cloudflare refuses the registration unless the client's OAuth callback is on the application's allowlist. In the client this shows up as an automatic-registration error or a request for a client ID and secret, as Gemini does. The **Allowed redirect URIs** part of the same panel edits that allowlist, so adding a client no longer needs Cloudflare Zero Trust access.

- **Known clients** fills in the callbacks of Claude, ChatGPT, Codex and other loopback clients on port 3118, and Gemini. Ticking one adds every callback it needs; unticking removes them all. A client shown as *partly listed* is missing some of them.
- **Redirect URIs** lists one URI per line. For a client that is not listed, copy its exact callback from its connector dialog. A trailing `/*` matches every sub-path. Cloud Harness accepts only `https://` URIs (a host may be a bracketed IPv6 address such as `https://[2001:db8::1]/cb`), or `http://` on `localhost` and `127.0.0.1`, without a query string or fragment, and refuses an origin-wide wildcard such as `https://client.example/*` on a public host. An invalid entry is reported by its position in the list.
- **Save redirect URIs** writes the whole list and reports success only after Cloudflare confirms it. Removing a URI asks for confirmation first, because clients that use that callback may no longer be able to register or complete a new sign-in, unless another listed URI or a loopback setting still allows them. Entries Cloudflare already holds are kept as they are; only URIs you add must follow the rules above.

The panel also shows whether dynamic client registration is on and whether Cloudflare accepts any `localhost` or `127.0.0.1` callback. It does not change those two settings. If the list in Cloudflare cannot be read, holds more than 128 entries, or contains an entry with a query string, credentials, or a fragment, or one that is not an absolute URI, the panel hides the list, explains why, and leaves editing to Cloudflare Zero Trust. Saves follow the same rules as the grant settings above: they need a read-write integration, a save is refused if the configuration changed after the page loaded, and each save is recorded in the [Audit log](/dashboard/audit) as `settings.oauth_redirect_uris.changed` with the URIs it added and removed.

### Connect Gemini

The Gemini web app may fail to register itself and ask for an OAuth client ID and secret. **Connect Gemini**, below the allowlist, creates them: paste the redirect URI from Gemini's **Copy redirect URI** and click **Create Gemini client**. A dialog shows the client ID and secret once, with copy buttons; Cloud Harness does not keep the secret, so if you lose it, create another client. Allow Gemini's callback first: tick **Gemini custom apps** under Allowed redirect URIs, or add `https://oauth-redirect.googleusercontent.com/r/*` in Cloudflare Zero Trust. When the provider integration can read the allowlist, the panel refuses a callback that is not on it. Each Google account has its own redirect URI, so each Gemini user creates their own client. Clients are recorded in the [Audit log](/dashboard/audit) as `oauth_client.registered` with the client ID only. The full Gemini setup is in [Gemini](/ai-tools/gemini).

## TypeSafe integration

The last panel stores your write-only TypeSafe API key and shows whether it is configured, whether the operator left TypeSafe egress on, and the endpoint and model in use. The key is per owner, unlike the instance-wide values above. See [TypeSafe Integration](/dashboard/typesafe).

## Agent policies

**Agent policies** at the top of the page opens the global execution policy for
coding agents. See [Agent Policies](/dashboard/agent-policies).

## Runtime accounts

**Runtime accounts** at the top of the page opens the accounts the managed
Codex CLI and Claude Code runtimes run on: stored provider keys and
subscription sign-in. See [Runtime Accounts](/dashboard/runtime-accounts).
