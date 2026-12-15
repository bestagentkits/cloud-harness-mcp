---
title: Operator Dashboard Overview
description: Tour of the Cloud Harness Mission Control operator dashboard.
---

# Operator Dashboard

The **Mission Control** operator dashboard is available at `https://harness.zuey.me/dashboard`. It is organised around operator intent — **Home**, **Operate**, **Configure**, **Data**, and **Admin** — rather than around the subsystems behind it. `/dashboard` is the Overview; it answers four questions above the fold (what needs attention, what is running, what it costs, and what expires soon) and every tile links into the filtered view that explains it.

## Key Sections

- **[Overview](/dashboard/):** Decision metrics first — Needs attention, Running now, Cost (with the scope it measured), and Expiring soon — then an Analytics section, then Access and Server information. Each figure links to the view behind it.
- **[Workspaces](/dashboard/workspaces):** Open, inspect, and finalize TTL-limited workspaces. Each workspace opens as a cockpit with Summary, Agents, Runtime, Terminal, Files, Git, Automation, Deploy, Artifacts, and Activity sections plus Renew lease, Finalize, recover and close actions.
- **[Terminal](/dashboard/terminal):** An interactive shell inside a workspace, from the cockpit's Terminal tab or the terminal dock on every page, plus the Terminal Hub (`/dashboard/terminals`) for every live terminal across your workspaces.
- **[Agents](/dashboard/agents):** Every coding agent across your workspaces with its parent-child hierarchy, status, model profile, age, TTL, tokens, cost, and budget utilisation; each agent opens into Overview, Usage, bounded Logs, and Messages (steer, follow-up, cancel). **Run Pi agent** starts a bounded run in a No network workspace on an ACTIVE model profile.
- **[Traces](/dashboard/traces):** One durable trace per coding-agent run with a KPI strip (errors, tokens, cost, latency p50/p95, time to first token), filters, a span waterfall, reconciliation against the usage ledger, and JSON, CSV, or OTLP JSON export. Shown only when the operator enables agent traces.
- **[Automations](/dashboard/automations):** Start a budgeted, read-only agent run when a GitHub, Linear, Jira, or signed custom webhook reports a label or state change you chose. Runs, Rules, Connections, Deliveries, and Metrics views; off unless the operator enables automations.
- **[Activity](/dashboard/activity):** One operational timeline with All, Agents, Tasks, MCP, Deployments, and Audit filters. Runtime rows are live; audit rows are retained and redacted, and every row says which it is.
- **[Approvals](/dashboard/approvals):** Coding steps the execution policy held for you, privilege grants and package plans, each with its real status and the digest a decision covers. Approve, Deny and Reject appear only on unexpired pending requests, and the rail counts only those.
- **[Projects](/dashboard/projects):** Track repositories and manage project-scoped environment configurations.
- **[Knowledge](/dashboard/knowledge):** Memories and journals with search, a link graph, and an editor that keeps unsaved drafts across a reload and asks before you leave one.
- **[Secrets & Credentials](/dashboard/secrets):** Manage global and project-scoped credentials encrypted at rest with AES-256-GCM and automatic ingest-time output stream redaction. Creating a secret is a dialog; the value is write-only.
- **[Models & Budgets](/dashboard/models):** Configure LLM provider credentials, model profiles, token pricing, and capability limits for coding agents.
- **[Skills & Skill Sets](/dashboard/skills):** Manage the skill library, provider imports, skill sets, and the toolkit registry.
- **[Integrations](/dashboard/integrations):** GitHub App authorization for private repository access. `/dashboard/github` redirects here.
- **[MCP Servers](/dashboard/mcp-servers):** The MCP Hub behind your gateway endpoint: register downstream MCP servers, search their tools, set permissions, and read call logs.
- **[Artifacts](/dashboard/artifacts):** Download and inspect workspace output files, build logs, and test results.
- **[API Access](/dashboard/api-keys):** Create and revoke static gateway keys for IDE and local CLI tools.
- **[Audit Logs](/dashboard/audit):** The durable security record, also reachable as the Audit filter inside the Activity Center.
- **[Settings](/dashboard/settings):** Instance-wide defaults applied to newly opened workspaces, and how long MCP OAuth clients stay signed in.
- **Changelog:** the release notes shipped with the running server, newest first, with the running version marked **Running**. Open it from the **Changelog** entry in the Admin group or by clicking the version at the foot of the left rail.
- **[Profile & Preferences](/dashboard/profile):** View signed-in identity details, edit the display name shown in the top-bar chip, and switch the theme with the System, Light and Dark control in the top bar (on a phone it is in the navigation drawer opened from the menu button), which persists server-side. Profile has no rail entry: the top-bar chip and the command palette are its entry points.

## Search and Version

- **Search:** press `CMD+K` or `CTRL+K` (or click the "Search or jump to…" field in the top bar) to jump to any dashboard page or find a workspace, project, secret, API key, model credential or profile, or artifact. Results cover the first page of each resource type. Memories and journals are searched on the Knowledge page, which has its own search. Press `Escape` or tap/click outside the palette to close it.
- **Server version:** the left rail shows the version of the running MCP server, so you can confirm which build answered a request; click it to open the Changelog. Changes merged after that release appear in the Changelog once the next release is published. The rail stays fixed beside the page and scrolls on its own when the navigation is taller than the window.
- **Account controls:** the top-bar chip shows your display name and opens the Profile page; the adjacent icon signs you out.

Every dashboard page ends with the same footer crediting [AgentKit](https://agentkit.best).

## New dashboard preview

A rebuilt dashboard is rolling out behind the `CLOUD_HARNESS_DASHBOARD_UI` setting, which defaults to `legacy`. To try it in one browser without changing the instance, add `?ui=react` to any dashboard address, such as `/dashboard?ui=react`; add `?ui=legacy` (or use **Use classic Dashboard** in its sidebar) to switch back, and you stay on the same page. The choice is stored in a browser cookie only. Your theme choice follows you between both versions.

In the new dashboard:

- **Pages keep their addresses as they move.** Filters stay in the URL, and reload, Back and Forward return you to the same view. Use the Classic Dashboard (`?ui=legacy`) for deciding policy-held agent actions. These pages are being ported; the classic version receives only critical security and data-integrity fixes.
- **Command palette:** press `Ctrl+K` or `Cmd+K`, or click **Search**, to jump to a page, a recently opened workspace, the current page's main action, a theme, or the assistant. The shortcut is ignored while you type in a terminal.
- **[Assistant](/dashboard/assistant):** the **Assistant** button opens an embedded operator agent that can open pages, read what you see and prepare changes. Every change it prepares waits for your confirmation in a dialog that shows the exact request.
- **Shortcuts:** `[` collapses or expands the sidebar, `/` moves focus to the workspace search box, and `Ctrl+Shift+Backquote` shows or hides the [terminal dock](/dashboard/terminal#terminal-dock) (ignored while you type in a terminal).
- **Small screens:** the menu button in the top bar opens the navigation as a drawer.
- **Display preferences:** text size, density, contrast and the sidebar state are saved in this browser only. The theme is saved to your account cookie. Animations are turned off when your system asks for reduced motion.
- **Migrated pages:** Overview, [Inbox](/dashboard/inbox), Workspaces, Agents (list and detail, with its Traces panel), Traces (list and trace detail), Activity, Audit, Projects and environments, Knowledge, Skills, Profile and Settings run in the new dashboard with the same data and actions as the classic pages. Their filters, tabs and selected item are part of the address, so a copied link opens the same view. Approvals (held agent actions, privilege grants and package plans), Packages, Secrets, API Access, Models & Budgets, Integrations, MCP Servers, Artifacts and Automations (runs, rules, connections, deliveries and metrics, each at its own address) also run in the new dashboard; an automation run links to its agent traces, and a trace links back to its automation run. Activity shows the pending approvals summary, including held agent actions, and deciding happens on the Approvals page. Settings saves, replaces and removes the TypeSafe key itself.
- **Workspace cockpit:** every tab (Summary, Agents, Runtime, Terminal, Files, Git, Automation, Deploy, Artifacts and Activity) works in the new dashboard; Runtime shows each task's output (`?task=` in the address) and lets you open, read and close shell sessions. The Automation tab approves or rejects a skill script's privilege grant in its run dialog.

## Design System & Security Invariants

- **Zero Secrets Rendered:** Container tokens, SSH private keys, and runner authentication credentials are never sent to or displayed in the dashboard. Dashboard search reads an allowlisted projection from seven resource endpoints and never indexes secret values, secret descriptions, or knowledge content.
- **No Client Storage (legacy dashboard):** In the current dashboard, theme preferences and session states are managed strictly via HttpOnly cookies and server session headers, and search results are cached in memory for the current page view only. The React Dashboard keeps the theme in the same HttpOnly cookie and may also store non-secret display settings and UI state in the browser. Secrets, keys, tokens and terminal output are never stored in the browser in either version.
- **Strict Content Security Policy (CSP):** Runs under `default-src 'none'` with no external CDN dependencies or tracking scripts. The terminal emulator is a pinned copy served by the harness itself, under the same policy.
