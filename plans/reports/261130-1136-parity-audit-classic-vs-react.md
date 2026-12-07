# Parity audit: Classic vs React Dashboard (#702, epic #551)

- Baseline: `claude/cool-bohr-kq5mfd` == `origin/dev` == main v2.6.0 (`2c95d530`), 2026-11-30.
- Previous audit: `e8bd0aa6` (2026-10-20). `git log --no-merges e8bd0aa6..HEAD -- apps/api/dashboard`
  lists **52** commits after the shallow clone was deepened (`git fetch --deepen=200`); before
  deepening, 7 grafted boundary commits showed as whole-tree adds and do not touch Classic.
- Method: static code read of `apps/api/dashboard/*.js` + `index.html`, `apps/dashboard/src/`,
  BFF routers and tests. **Status: code-read only. Nothing here proves browser parity.**
- Status values: implemented / partial / missing / deferred / drop. "Owner" = open issue that owns the gap.

## 1. Classic commits since e8bd0aa6 (grouped by area)

| Area | Classic behaviour (commit / file) | React status | Evidence (React src + tests) | Owner |
| --- | --- | --- | --- | --- |
| Automations | Page for runs, rules, connections, deliveries; replay, health, metrics; outbound credential update/clear; Linear/Jira hints; actor allowlist on stable ids; ingress hints (`69fd6e01`, `b0e2c098`, `29cf224b`, `d6f97479`, `08f2bb92`, `8390e67c`, `9a663b93`; `dashboard.js`, `dashboard-render.js`) | missing | No `features/automations`; `/automations` absent from `DASHBOARD_REACT_ROUTES` (`apps/api/src/dashboard-react-assets.ts:34-37`) | #556 |
| Automations: coding | Coding run receipts with `actionsCursor` paging ("Show older actions"), edit coding rules (`b4c7aa45`, `cef72b02`) | missing | as above | #556 |
| Automations: notif links | Inbox renders source issue/PR/trace links for automation notifications (`cce45a4`, `dashboard-inbox.js`) | missing | no inbox page | #556 / #554 |
| Inbox | Inbox page, unread filter, nav badge gated on `/inbox/status`, mark-all scoped to loaded page and bounded by insertion order, re-read after mark-all (`b5406974`, `0f6f472`, `64f9929`, `ea41e94`) | missing | no `features/inbox`; `/inbox` not in allowlist | #554 |
| Traces | Traces list/detail/waterfall, agent-detail Traces panel, export, stable cursors and filters, KPI "as of" label while rows refresh (`b9f58aad`, `d903ade3`, `3668e012`) | missing | no `features/traces`; `/traces` not in allowlist | #555 |
| Agent policies | Global/project editor, preview, simulation, history, `expectedVersion`, weakening reconfirm bound to operation+history (`weakeningDigest`), orphaned previews, Jev advisor edit/explain, CI/manifest escalation copy (`3b699fd4`, `9300cf04`, `3404f007`, `49407efa`, `09d7338`, `d31f852`; `dashboard-policies.js`) | missing | no `features/agent-policies`; `/settings/agent-policies` and `/projects/:id/agent-policies` hit the client not-found page | #558 |
| Multi-repo | Repository selector + `?repository=` for Files/Git/Terminal, summary explorer (`367a46f0`, `42c4185a`) | missing | cockpit `validateSearch` has no `repository` (`features/workspace-cockpit/cockpit-tab-registry.ts:64-75`); no `/repositories` caller in `apps/dashboard/src` | #559 |
| Multi-repo finalize | Finalize dialog asks which repository and sends `repositoryId` (`1ea1ed11`; `dashboard-render.js:302-310`, `dashboard.js:4937-4940`) | missing | `workspace-cockpit.tsx:104` sends `{all, push, commitMessage, idempotencyKey}` only; `finalize-dialog.tsx` has no repository field | #575 (item 4) / #559 |
| Repo-targeted runs | Skill run and hook run carry the listing's `repositoryId` (`1f2d2c3`) | implemented | `automation-model.ts:55-78`, `tabs/automation-tab.tsx:115`; `cockpit-models.test.ts`, `automation-tab.test.tsx` | — |
| Skill-run grant | Approve/reject the privilege grant and retry with `approvalGrantToken`; name a missing script / stale approval; reject a declined grant; grant binds the whole request (`95e7850`, `ad5c45f`, `157df60`) | missing | `tabs/automation-tab.tsx:96-115` sends only `{script, expectedContentSha256[, repositoryId]}` | #565 |
| Skill-run result | Exit code, bounded output, `executionMode`, signal, failed or not; result cleared on retry (`34ed597`, `6566ad0`) | implemented | `tabs/run-result.tsx:18`, `automation-model.ts:14,111` | — (#575 item 3 done) |
| Hook run | Run one named hook against the rendered manifest digest (`0eb9ac1`); inactive hooks runnable | implemented | `automation-model.ts:76-78` (`expectedManifestSha256`), `automation-tab.tsx:206-230`; `automation-tab.test.tsx` | — (#575 item 5 done) |
| Hook activation badge | Badge only when runner reports `active` true/false; none when unreported (`dc86ec8`) | partial | `automation-model.ts:47` maps missing `active` to `true`, so an older runner's hooks read "Active" (`automation-tab.tsx:212`) | UNOWNED (minor, fold into #575) |
| Input patterns | Escape `-` in `pattern=` so v-flag browsers enforce them (`a59f4f3`, `6566ad0`) | partial | `features/models/profile-review-step.tsx:137` still has `pattern="[A-Za-z0-9._-]+"` (invalid under the `v` flag, so the browser ignores it). JS check `models-wizard-state.ts:230` still refuses bad ids, so no data impact | UNOWNED (minor) |
| Skill import cancel | Cancel fences on the job's real `generation` (`6d0d1cd`) | implemented | `skill-model.ts:185-187`, `skill-import-progress.tsx:56`; `skill-model.test.ts:63`. Stale e2e comment: `e2e/skills.spec.ts:215` says the projection has no generation (false since `6d0d1cd`) | — |
| Files partial read | Never save a partial `files_read` window as the whole file (`64f8f04`) | implemented | see section 3 | #550 (fixed, issue still open, label `done`) |
| Files binary | Binary/invalid-UTF-8 read is read-only (`2f4eace`, #652) | implemented | see section 3 | #579 (fixed, issue still open, label `done`) |
| Models wizard | Keep policy-gated coding operations when editing a profile (`0d325879`) | implemented | `models-wizard-state.ts` `retainedOperations`; `models-wizard-state.test.ts:21,111-212` | — (#575 item 1 done) |
| Held agent actions | Approvals page "Agent actions": decide with `expectedDigest`, gate/advisor reasons, diff, held verify command shown token by token (`7282e95`, `0eb179f`; `dashboard-action-approvals.js:83-137`) | missing | no `/agent-approvals` caller in `apps/dashboard/src`; `features/approvals/` covers grants and package plans only | #700 |
| Lifetime ceiling | Settings: maximum requestable lifetime (`maxWallTtlSeconds`), cross-field checks; renew says "renewed only until the maximum lifetime" (`6795986`) | implemented | `features/settings/lifecycle-model.ts:20-21,106-191`, `lifecycle-section.tsx`; `lifecycle-model.test.ts`; `e2e/settings.spec.ts:103-160`; renew `workspace-cockpit.tsx:92-93` | — |
| Open workspace | Classic launch form wired: one idempotency key per intent, in-flight guard, errors, skill sets (`42ff10e`/`f4b26c2`, #638/#639) | implemented | `features/workspaces/open-workspace-model.ts:215-225`; `e2e/complex-pages.spec.ts:35,117,148` (key across lost answer, new key on changed intent, stale set generation) | — |
| Skill upload | In-flight guard; per-entry `message` next to the code (`f4b26c2`) | implemented | `skill-upload-dialog.tsx:85,94`; `e2e/skills.spec.ts:166` | — |
| GitHub user auth | Org members use the App via their own user authorization: Connect / Reconnect / Disconnect card, not-configured note (`bbb1c78`, #658) | implemented | `features/github/github-page.tsx:163-227`; `e2e/states.spec.ts:262-303`; `github-model.test.ts` | — |
| GitHub ownership | Verify GitHub user ownership before binding; setup callback without `state` offers "Verify with GitHub" (`cdadb36`, #651/#640) | implemented | `github-callback-search.ts` (`verify` kind), `github-page.tsx:310-324`; `e2e/states.spec.ts:183,196`; `app-shell.test.tsx` | — |
| GitHub setup redirect | `/dashboard/github` 302 keeps the setup query (`975a269`, `7d3d9b4`) | implemented (server) | `apps/api/src/dashboard-assets.ts:162,210`; React router excludes compat paths from its fallback (`dashboard-react-assets.ts:26,135`); `apps/api/test/dashboard-app-mount.test.ts:89-97` | — |
| Terminal dock | Persistent workspace terminal dock on every page, header toggle, Ctrl+Shift+` shortcut (`7772776`, #426; `index.html:22,54`, `dashboard.js:1503`) | missing | no dock in `app/app-shell.tsx`; `features/terminal/` has page + cockpit tab only | #701 |
| Sidebar version | Server version in the sidebar foot linking to the changelog (`7e0a1f1`, #662) | implemented | `components/layouts/sidebar-version.tsx`, `app-shell.tsx:100`, `routes/changelog.tsx`; `sidebar-version.test.ts`, `changelog-model.test.ts` (no Playwright spec) | — |
| Redirect URIs | Manage MCP client redirect URIs, Gemini preset, confirm removal (`e43c6ef`, #667; `dashboard.js:3289`) | implemented | `oauth-section.tsx:168-178`, `oauth-redirect-section.tsx`, `oauth-redirect-model.ts`; `oauth-redirect-model.test.ts`; `e2e/settings.spec.ts:215,252` | — (hardening #668) |
| Gemini client | Create a Gemini OAuth client, one-time ID+secret reveal (`92bf2ac`, #672; `dashboard.js:3376`) | implemented | `gemini-client-section.tsx:13-101` (`useOneTimeReveal`), `oauth-section.tsx:180`; `gemini-client-model.test.ts`; `e2e/settings.spec.ts:263` (never stored) | — |

## 2. Item 2 confirmations

| Feature | React status | Evidence |
| --- | --- | --- |
| Gemini OAuth client (#672) | implemented | `features/settings/gemini-client-section.tsx`, `e2e/settings.spec.ts:263` |
| Client redirect URIs (#667) | implemented | `oauth-redirect-section.tsx`, `e2e/settings.spec.ts:215,252` |
| Sidebar version + changelog (#662) | implemented (unit tests only) | `sidebar-version.tsx`, `sidebar-version.test.ts`, `changelog-model.test.ts` |
| GitHub user authorization (#658/#642) | implemented | `github-page.tsx:163-227`, `e2e/states.spec.ts:262-303` |
| Setup callback without state (#640) | implemented | `github-callback-search.ts` `verify`, `e2e/states.spec.ts:196` |
| Lifecycle settings incl. ceiling (#633) | implemented | `lifecycle-model.ts`, `e2e/settings.spec.ts:103-160` |
| `workspace_open` lifetime request (#633) | **missing in both shells** | BFF passes the body through (`dashboard-router.ts:344-346`), but neither the Classic form (`dashboard.js:5502-5512`: `repositoryUrl`, `ref`, `networkProfile`, skills) nor React (`open-workspace-model.ts:215-225`) sends `ttlSeconds`/`idleTtlSeconds`. Not a Classic-parity gap; new UI gap → UNOWNED |
| Skill library create errors / skill-set launch (#639/#660) | implemented | Error text is server-side (classified codes); React shows per-row `message` (`skill-upload-dialog.tsx:85`), set launch with `expectedGeneration` (`e2e/complex-pages.spec.ts:148`) |

## 3. File safety (#550 partial window, #579 binary) in both shells

| Shell | Guard | Evidence (code) | Tests |
| --- | --- | --- | --- |
| BFF (shared) | Passes `eof`, `binary`, `bytesReturned`, `totalBytes` through | `apps/api/src/dashboard-response.ts:611-614` | — |
| Classic | `isWholeFileRead` = `eof === true`; `isBinaryFileRead` = `binary === true`; read-only textarea + notice; submit refuses before PUT | `dashboard-render.js:1669-1694`, `dashboard.js:5279-5280` | `apps/api/test/dashboard-multi-repository.test.ts:399-421` (partial, missing `eof`, binary) |
| React | `whole = eof === true`, `binary = binary === true`; `isSavable = whole && !binary`; textarea `readOnly`; submit refuses with a toast before PUT | `features/workspace-cockpit/files-model.ts:12-57`, `tabs/files-tab.tsx:28-29,217-227,246-261` | `tabs/files-tab.test.tsx:31,53,60,76`; `cockpit-models.test.ts:45-46`. No Playwright case for partial/binary in `e2e/workspace-tabs.spec.ts` |

Verdict (code-read): React Files tab is safe for both. In both shells text patch and delete stay available
on partial/binary reads, same as each other. #550 and #579 are open with label `done`; close them once
browser-verified. #575 repository-scoped finalize: **missing** in React (`workspace-cockpit.tsx:104`).

## 4. Skill library, create, launch, lifecycle requests

| Area | Classic | React | Status | Owner |
| --- | --- | --- | --- | --- |
| Archive upload | guard + row message | `skill-upload-dialog.tsx` | implemented | — |
| Custom create / fork | posts with fence 0 | `e2e/skills.spec.ts:245`, `skill-model.ts:137` | implemented | — |
| Skill set CRUD | create via sets; list/rename/delete | `skill-sets.tsx`, `e2e/skills.spec.ts:266` | implemented | — |
| Launch with sets/overrides/toolkits | Classic: sets + overrides | React adds toolkits and draft restore | implemented (React superset) | — |
| Launch lifetime (`ttlSeconds`, `idleTtlSeconds`) | none | none | missing (both) | UNOWNED |
| Multi-repository launch | none (single `repositoryUrl`) | none | missing (both) | #559 (scope note: "verify backend support for multi-repo launch") |
| Classic finalize idempotency | Classic finalize sends no `idempotencyKey` (`dashboard.js:4937-4940`) | React sends one | React better; Classic defect, not ported | — |

## 5. Deep-link producers vs React

React serves only `DASHBOARD_REACT_ROUTES` (`dashboard-react-assets.ts:34-37`); others get the not-found shell (404).

| Producer | Link | React served? | Owner |
| --- | --- | --- | --- |
| `apps/runner/src/notifications/notification-emitter.ts:197` | `/dashboard/automations/runs/:wfl_id` | no (404) | #556 |
| `notification-emitter.ts:248` | `/dashboard/traces/:trc_id` | no (404) | #555 |
| `notification-emitter.ts:337` | `/dashboard/agents/:agent_id` | yes (`routes/agents.$agentId.tsx`) | — |
| `notification-emitter.ts:358,382` (waiting_for_human, approval.decided) | `/dashboard/approvals` | route yes, but held agent actions not shown | #700 |
| Notification adapters/dispatcher | forward the same relative `link` (`notification-dispatcher.ts:201`) | as above | — |
| `apps/api/src/dashboard-response.ts:929-933` attention | `/dashboard/workspaces/:id/summary` | yes | — |
| `dashboard-response.ts:938,1127` | `/dashboard/agents/:id` | yes | — |
| `dashboard-response.ts:940` | `/dashboard/approvals` | yes | — |
| `dashboard-gateway-router.ts:133,147-150` | `/dashboard/mcp-servers[/:id]?oauth=…&reason=` | yes (`mcp-detail-search.ts`) | — |
| `packages/contracts/src/internal-runner-api.ts:249` | `/dashboard/integrations/github?code&state[&error]` | yes (`github-callback-search.ts`) | — |
| GitHub App setup URL | `/dashboard/integrations/github?installation_id&state&setup_action` | yes | — |
| `dashboard-assets.ts:144-146,209-211` compat | `/dashboard/overview`, `/dashboard/github`, `/dashboard/integrations/mcp-servers` | yes (302 kept in React mode) | — |
| `config.ts:313` OAuth callback | `/dashboard/mcp-oauth/callback` | server route, excluded from SPA | — |
| `?ui=react\|legacy` canary | any page | yes (`dashboard-react-assets.ts:205-216`) | — |
| Classic internal | `/dashboard/inbox`, `/dashboard/inbox?unread=1` | no | #554 |
| Classic internal | `/dashboard/traces`, `/dashboard/traces?agentId=`, `?state&profileId&workspaceId&window` | no | #555 |
| Classic internal | `/dashboard/automations[/rules\|/connections\|/deliveries\|/metrics]` (`?ruleId`, `?state`, `?connectionId`) | no | #556 |
| Classic internal | `/dashboard/settings/agent-policies`, `/dashboard/projects/:id/agent-policies` | shell served, client not-found | #558 |
| Classic internal | `/dashboard/workspaces/:id/{files,git,terminal}?repository=` | route yes, `repository` dropped | #559 |
| Classic internal | `/dashboard/agents?status=RUNNING`, `/dashboard/workspaces?expiring=60`, `/dashboard/audit?cursor=`, `/dashboard/artifacts?cursor=`, `/dashboard/workspaces/:id/files?path&file` | yes | — |
| Classic internal | `/dashboard/api/v1/traces/:id/export?format=` (download) | BFF, not a page | #555 |

## 6. Other Classic-only actions found (not from the commit list)

| Area | Classic behaviour | React status | Evidence | Owner |
| --- | --- | --- | --- | --- |
| TypeSafe key | Save / rotate (`expectedGeneration`) / remove the TypeSafe integration credential (`dashboard-api.js:39-42`, `dashboard.js:3107-3190`) | missing (read-only status + "open classic Dashboard" link) | `features/settings/typesafe-section.tsx:17-19,63`, `typesafe-model.ts:3-4` | **UNOWNED** |
| Nav feature gates | Inbox/Traces nav entries gated on `/inbox/status`, `/traces/status`, unread badge | missing | `app/page-registry.ts` has no inbox/traces pages | #554 / #555 |
| Approvals badge | counts held agent actions | missing | `lib/approvals-summary.ts` reads grants + package plans | #700 |

Not Classic gaps (no Classic UI either): #681 agent runtime settings, #494 event subscriptions and
decision-plane status, #512 artifact restore, #393 agent spawn — remain deferred to their issues.

## 7. UNOWNED gaps and proposed issue titles

| # | Gap | Severity | Proposed issue title |
| --- | --- | --- | --- |
| U1 | TypeSafe credential save/rotate/remove exists only in Classic; React links out | medium (blocks Classic removal #576) | `feat(dashboard): port the TypeSafe key save, rotate and remove to React Settings` |
| U2 | Neither shell lets the open-workspace wizard request a lifetime up to `maxWallTtlSeconds` (MCP-only today) | low (product decision: build or record "MCP-only") | `feat(dashboard): request a workspace lifetime up to the instance ceiling in the open-workspace wizard` |
| U3 | React shows "Active" for a hook whose runner omits `active` (Classic shows nothing) | low | fold into #575, or `fix(dashboard): show no hook activation badge when the runner does not report it` |
| U4 | `profile-review-step.tsx:137` unescaped `-` in `pattern` (ignored under the `v` flag; JS check still holds) | low | `fix(dashboard): escape the hyphen in the React profile id input pattern` |
| U5 | No Playwright coverage for partial/binary Files reads; stale comment in `e2e/skills.spec.ts:215` | low (test debt) | `test(dashboard): Playwright coverage for partial and binary file reads` |

Housekeeping: #550 and #579 are fixed in code in both shells but still open (label `done`); #575 is
labelled `in review` with only finalize `repositoryId` left, which #559 also scopes.
