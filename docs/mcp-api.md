# MCP usage and tool semantics

Start with [Connection and normal workflow](mcp-api/connection-and-workflow.md).
The generated [tool reference](https://docs.harness.agentkit.best/reference/tools)
lists every input; these documents explain the semantics:

| Document | Covers |
| --- | --- |
| [Connection and normal workflow](mcp-api/connection-and-workflow.md) | Connection, tool profiles, MCP gateway, the normal workflow, error remediation, runner failures and batch callers |
| [Opening workspaces](mcp-api/workspaces.md) | Project launch defaults and knowledge, multi-repository workspaces, local stdio mode, repository opening policy |
| [Workspace tools](mcp-api/workspace-tools.md) | Files, commands, tasks, packages, Git, leases and recovery, operations, artifacts, skills and hooks |
| [GitHub tools](mcp-api/github-tools.md) | `github_read`, `github_action`, repository listing and creation, repository-context reads |
| [Coding agents](mcp-api/agents.md) | The `agent_*` operations: spawn options, status, results, messages, missions, verification |
| [Agent sessions, engines and receipts](mcp-api/agent-sessions-and-engines.md) | Sessions and `continueFrom`, the durable and managed CLI engines, tool receipts and replay |
| [Agent traces, models and runtime accounts](mcp-api/agent-traces-models-and-accounts.md) | Traces, model setup and spend, runtime accounts and admission, repository guidance |
| [Skills, apps and prompts](mcp-api/skills-apps-and-prompts.md) | Skills over MCP, the workspace explorer app, prompts and context resources |
| [Approvals, events and automations](mcp-api/approvals-events-and-automations.md) | Owner approvals and waits, MCP Events, the notification inbox, automation management tools |
