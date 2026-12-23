# Security model

This page states the intended use and the trust boundaries. The controls live in
focused documents:

| Document | Covers |
| --- | --- |
| [Authentication and local mode](security/authentication.md) | Public authentication and request controls, MCP gateway egress, the downstream OAuth client, local stdio, repository capability preflight |
| [Events and automations](security/events-and-automations.md) | MCP Events webhook egress, webhook automation ingress, coding automations |
| [Executor and repositories](security/executor-and-repositories.md) | Executor and network restrictions, repository and GitHub credentials, repository cache, multi-repository workspaces, brokered GitHub actions |
| [Tools, secrets and storage](security/tools-secrets-and-storage.md) | Storage zones, skills, MCP Apps views, tool profiles, privileged execution, secrets and redaction, managed packages, storage and state limits, stored agent traces and notifications |
| [Dashboard](security/dashboard.md) | Dashboard Terminal, the React shell, path ids, the webchat |
| [Agent policies](security/agent-policies.md) | Decision plane, capability presets, agent execution policies |
| [Agent context and state](security/agent-context-and-state.md) | Provenance, guidance, sessions, tool receipts, missions, memories, hooks, toolkits, Model Gateway credentials |
| [Agent engines and runtime accounts](security/agent-engines-and-accounts.md) | Durable engine, native subscription login, account ownership, grants and health |

## Intended use

Cloud Harness MCP is for one authenticated trusted owner, or a named set of
mutually trusted operators in one security domain, operating owner-approved
repositories. It is not an anonymous service, a general team sandbox, or a
hostile multi-tenant platform. Principal-qualified authorization prevents
accidental cross-operator access; it does not strengthen the shared-kernel
executor boundary.

`exec_run`, interactive shells and sessions, detached tasks, repository hooks,
skill scripts, and repository-defined deployments are intentional remote code
execution inside the executor. Public authentication controls who may request
that execution; it does not make the repository code trustworthy.

## Trust boundaries

Trusted control plane:

- the VPS, Docker daemon, deployment identity, nginx, API, runner, runtime
  configuration, and executor image;
- the rootful runner's Docker socket mount, which is host-root-equivalent
  authority.

Untrusted execution input:

- repository content, dependencies, Git metadata, hook and deployment
  manifests, skills, memories, commands supplied through tools, and webhook
  event data received by automations.

The API is deliberately separated from Docker authority. A credential-free
TCP proxy is the only Compose service with a loopback-published port. It joins
the API frontend network but not the API/runner control network, and the API
joins the internal frontend and control networks plus a dedicated egress
network required to retrieve the configured Cloudflare Access JWKS. JWKS
fetching remains limited by the verifier's fixed URL, redirect rejection,
timeouts, response bounds, and key-cache controls. The runner has no
published port and is the only service with `/var/run/docker.sock`; it uses a
separate egress network for DNS validation, optional GitHub App calls, and
the optional Cloudflare Access API integration while the API/runner control
network remains internal.
The executor does not receive that socket, host credentials, or arbitrary host
mounts. The exact container flags are owned by
[`apps/runner/src/workspace-service.ts`](../apps/runner/src/workspace-service.ts);
Docker-backed checks live in
[`test/integration/docker-sandbox.docker.test.ts`](../test/integration/docker-sandbox.docker.test.ts).

Rootful Docker and a shared kernel remain the principal limitation. A runner
compromise can control the host, and a container escape crosses the executor
boundary. Do not expose this design to mutually distrustful tenants. That
requires a separate execution host or VM/microVM-grade boundary, quota-backed
storage, per-tenant identity/authorization, and stronger abuse controls. For the
architectural roadmap, hardware-isolated microVM criteria, and formal owner
gating governing future multi-tenant platform expansion, see
[`docs/adr/0001-multi-tenant-isolation-and-haas-ladder.md`](adr/0001-multi-tenant-isolation-and-haas-ladder.md).
