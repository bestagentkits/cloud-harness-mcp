import { runInNewContext } from 'node:vm';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport, type AuthInfo, type McpServer } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MCP_APP_MIME_TYPE,
  ToolResultSchema,
  WORKSPACE_EXPLORER_ALLOWED_TOOLS,
  WORKSPACE_EXPLORER_RESOURCE_URI,
  type RunnerPrincipalSelector,
  type RunnerResponse
} from '@cloud-harness/contracts';
import { bindWorkspace, createCloudHarnessServer, createCloudHarnessServerFactory, createWorkspaceBoundServerFactory } from '../src/mcp-server.js';
import type { OperationBackend } from '../src/operation-backend.js';
import type { RunnerClient } from '../src/runner-client.js';
import { workspaceExplorerConfig, workspaceExplorerHtml, workspaceExplorerScript } from '../src/mcp-apps/workspace-explorer-resource.js';
import {
  boundedText,
  diffLines,
  initialExplorerState,
  isSafeAttribute,
  mountViewNode,
  normalizeToolResult,
  parseGitStatus,
  renderFiles,
  renderGit,
  renderTabs,
  sortEntries,
  type ExplorerActions,
  type ViewDocument,
  type ViewElement,
  type ViewEvent
} from '../src/mcp-apps/workspace-explorer-view.js';

const WORKSPACE = `ws_${'A'.repeat(24)}`;
const OTHER_WORKSPACE = `ws_${'B'.repeat(24)}`;
const REPO_API = `repo_${'C'.repeat(24)}`;
const REPO_WEB = `repo_${'D'.repeat(24)}`;
// A file name cannot hold a slash, so the name probe keeps only the markup half.
const MALICIOUS_NAME = '<img src=x onerror="alert(1)">';
const MALICIOUS = '<img src=x onerror="alert(1)"></script><script>parent.postMessage({method:"tools/call",params:{name:"exec_run"}},"*")</script>';

// ---------------------------------------------------------------- a minimal DOM double

type FakeText = { kind: 'text'; data: string };
class FakeNode implements ViewElement {
  readonly kind = 'element';
  readonly attributes = new Map<string, string>();
  readonly listeners = new Map<string, Array<(event: ViewEvent) => void>>();
  children: Array<FakeNode | FakeText> = [];
  focused = false;
  scrollTop = 0;
  constructor(readonly tag: string, private readonly owner: FakeDocument) {}
  setAttribute(name: string, value: string) { this.attributes.set(name, value); }
  getAttribute(name: string) { return this.attributes.get(name) ?? null; }
  appendChild(child: unknown) { this.children.push(child as FakeNode | FakeText); return child; }
  addEventListener(type: string, listener: (event: ViewEvent) => void) { this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]); }
  replaceChildren(...nodes: unknown[]) { this.children = nodes as Array<FakeNode | FakeText>; }
  focus() { this.focused = true; this.owner.activeElement = this; }
  get text(): string { return this.children.map((child) => (child instanceof FakeNode ? child.text : child.data)).join(''); }
  click() { this.fire('click', {}); }
  fire(type: string, event: ViewEvent) { for (const listener of this.listeners.get(type) ?? []) listener(event); }
  all(): FakeNode[] { return [this, ...this.children.flatMap((child) => (child instanceof FakeNode ? child.all() : []))]; }
}

class FakeDocument implements ViewDocument {
  readonly created: string[] = [];
  readonly app = new FakeNode('div', this);
  readonly documentElement = { attributes: new Map<string, string>(), scrollHeight: 100 as number, setAttribute(name: string, value: string) { this.attributes.set(name, value); } };
  activeElement: FakeNode | null = null;
  createElement(tag: string) { this.created.push(tag); return new FakeNode(tag, this); }
  createTextNode(data: string): FakeText { return { kind: 'text', data }; }
  getElementById(id: string) { return id === 'app' ? this.app : null; }
}

const noopActions: ExplorerActions = {
  selectView() {}, selectRepository() {}, refreshStatus() {}, previewChange() {}, openDirectory() {}, openFile() {}, moreEntries() {}, morePreview() {}, refreshGit() {}, toggleStaged() {},
  diffPath() {}, moreDiff() {}, refreshTasks() {}, moreTasks() {}, selectTask() {}, moreTaskOutput() {}
};

// ---------------------------------------------------------------- server fixtures

type Call = { operation: string; input: Record<string, unknown>; principal: RunnerPrincipalSelector };
const ok = (data: unknown): RunnerResponse => ({ ok: true, message: 'ok', data, truncated: false });

function fakeRunner(respond: (call: Call) => RunnerResponse) {
  const calls: Call[] = [];
  const client = {
    async call(operation: string, input: Record<string, unknown>, principal: RunnerPrincipalSelector) {
      const call = { operation, input, principal };
      calls.push(call);
      return respond(call);
    },
    async callInternal() { return ok({}); }
  } as unknown as RunnerClient;
  return { client, calls };
}

const principal: RunnerPrincipalSelector = { kind: 'external', issuer: 'https://team.cloudflareaccess.com', subject: 'owner-a' };
const authInfo: AuthInfo = { token: 'opaque', clientId: 'owner-a', scopes: [], extra: { principal, externalPrincipal: { issuer: principal.issuer, subject: principal.subject } } };

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

async function connect(server: McpServer): Promise<Client> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'apps-test', version: '1.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  closers.push(async () => { await client.close(); await server.close(); });
  return client;
}

const activeWorkspace = (workspaceId = WORKSPACE) => ok({
  workspaceId,
  repositoryUrl: 'https://github.com/example/repo.git',
  ref: 'main',
  status: 'ACTIVE',
  expiresAt: '2026-12-05T10:00:00.000Z',
  hardExpiresAt: '2026-12-05T12:00:00.000Z',
  leaseState: 'ACTIVE',
  leaseWarnings: [],
  capabilities: { internal: 'not for the view' }
});

// ---------------------------------------------------------------- tests

describe('workspace explorer MCP App resource', () => {
  it('serves a self-contained versioned HTML view with the MCP Apps content type and no network allowances', async () => {
    const client = await connect(createCloudHarnessServerFactory(fakeRunner(() => ok({})).client)({ era: 'modern', authInfo } as never));
    const listed = (await client.listResources()).resources.find((resource) => resource.uri === WORKSPACE_EXPLORER_RESOURCE_URI);
    expect(listed).toMatchObject({ mimeType: MCP_APP_MIME_TYPE, name: 'workspace-explorer-v1' });

    const read = await client.readResource({ uri: WORKSPACE_EXPLORER_RESOURCE_URI });
    expect(read.contents).toHaveLength(1);
    const content = read.contents[0] as { uri: string; mimeType: string; text: string; _meta?: { ui?: { csp?: Record<string, unknown[]> } } };
    expect(content.mimeType).toBe(MCP_APP_MIME_TYPE);
    expect(content.text).toBe(workspaceExplorerHtml());
    expect(Object.values(content._meta?.ui?.csp ?? { missing: [1] }).every((domains) => domains.length === 0)).toBe(true);
    expect(content.text).toContain('<div id="app"></div>');
    expect(content.text).toContain('prefers-color-scheme: dark');
    // No remote assets: no external URL, no loaded script, stylesheet, image, or frame.
    expect(content.text).not.toMatch(/https?:\/\/|<link\b|<img\b|<iframe\b|<script\s+src|@import|url\(/i);
  });

  it('inlines the script verbatim and leaves the CSP to the host', () => {
    const html = workspaceExplorerHtml();
    const script = workspaceExplorerScript();
    expect(html).toContain(`<script>${script}</script>`);
    expect(html.match(/<script>/g)).toHaveLength(1);
    expect(script).not.toContain('<!--');
    // Hosts inject their own bridge scripts into the document, so it declares no CSP of its own; the
    // host-enforced `_meta.ui.csp` with empty allowlists is the boundary.
    expect(html).not.toMatch(/http-equiv|Content-Security-Policy/i);
  });

  it('builds the view without markup sinks, dynamic code, or credentials', () => {
    const script = workspaceExplorerScript();
    expect(script).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\s*\(|new Function|setAttribute\(\s*['"]on|localStorage|sessionStorage|document\.cookie|fetch\(|XMLHttpRequest|WebSocket/);
    expect(script).not.toContain('</');
    expect(script).not.toMatch(/Bearer |secret|apiKey|access_token/i);
    // Every serialized function resolves without module scope.
    expect(() => runInNewContext(script, { window: { document: { getElementById: () => null } } })).not.toThrow();
  });

  it('is not served by backends without MCP Apps, such as the local stdio backend', async () => {
    const client = await connect(createCloudHarnessServer({ call: async () => ok({}) }));
    expect((await client.listTools()).tools.map((tool) => tool.name)).not.toContain('workspace_show_ui');
    expect(client.getServerCapabilities()?.resources).toBeUndefined();
  });

  it('serves the view on a backend that has MCP Apps but no Skills extension', async () => {
    const backend: OperationBackend = { apps: true, call: async () => activeWorkspace() };
    const client = await connect(createCloudHarnessServer(backend));
    expect((await client.listResources()).resources.map((resource) => resource.uri)).toEqual([WORKSPACE_EXPLORER_RESOURCE_URI]);
    expect((await client.readResource({ uri: WORKSPACE_EXPLORER_RESOURCE_URI })).contents[0]).toMatchObject({ mimeType: MCP_APP_MIME_TYPE });
    await expect(client.readResource({ uri: 'ui://cloud-harness/other.html' })).rejects.toThrow();
  });
});

describe('workspace_show_ui tool', () => {
  it('authorizes through workspace_status for the session principal and returns a text and structured fallback', async () => {
    const runner = fakeRunner((call) => (call.operation === 'workspace_status' ? activeWorkspace() : ok({})));
    const client = await connect(createCloudHarnessServerFactory(runner.client)({ era: 'modern', authInfo } as never));
    const result = await client.callTool({ name: 'workspace_show_ui', arguments: { workspaceId: WORKSPACE, view: 'git' } });

    expect(runner.calls).toEqual([{ operation: 'workspace_status', input: { workspaceId: WORKSPACE }, principal }]);
    expect(result.isError).toBe(false);
    const envelope = ToolResultSchema.parse(result.structuredContent);
    expect(envelope.data).toEqual({
      workspaceId: WORKSPACE,
      view: 'git',
      workspace: {
        workspaceId: WORKSPACE, status: 'ACTIVE', ref: 'main', repositoryUrl: 'https://github.com/example/repo.git',
        expiresAt: '2026-12-05T10:00:00.000Z', hardExpiresAt: '2026-12-05T12:00:00.000Z', leaseState: 'ACTIVE', leaseWarnings: []
      }
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0]?.text ?? '';
    expect(text).toContain(WORKSPACE);
    expect(text).toContain('files_list');
  });

  it('defaults to the active workspace the runner resolves', async () => {
    const runner = fakeRunner(() => activeWorkspace(OTHER_WORKSPACE));
    const client = await connect(createCloudHarnessServerFactory(runner.client)({ era: 'modern', authInfo } as never));
    const result = await client.callTool({ name: 'workspace_show_ui', arguments: {} });
    expect(runner.calls[0]?.input).toEqual({});
    expect(ToolResultSchema.parse(result.structuredContent).data).toMatchObject({ workspaceId: OTHER_WORKSPACE, view: 'files' });
  });

  it('lists the repositories of a multi-repository workspace and passes a requested repository to the view', async () => {
    const runner = fakeRunner(() => ok({
      ...(activeWorkspace().data as Record<string, unknown>),
      primaryRepositoryId: REPO_API,
      repositories: [
        { repositoryId: REPO_API, alias: 'api', repositoryUrl: 'https://github.com/example/api.git', ref: 'main', access: 'read-write', primary: true, path: 'repos/api', extra: 'dropped' },
        { repositoryId: REPO_WEB, alias: 'web', repositoryUrl: 'https://github.com/example/web.git', ref: 'dev', access: 'read-only', primary: false, path: 'repos/web' }
      ]
    }));
    const client = await connect(createCloudHarnessServerFactory(runner.client)({ era: 'modern', authInfo } as never));
    const result = await client.callTool({ name: 'workspace_show_ui', arguments: { workspaceId: WORKSPACE, repositoryId: 'web', view: 'git' } });
    // The selector is not resolved here: the runner validates it on every read the view makes.
    expect(runner.calls).toEqual([{ operation: 'workspace_status', input: { workspaceId: WORKSPACE }, principal }]);
    const data = ToolResultSchema.parse(result.structuredContent).data as Record<string, unknown>;
    expect(data).toMatchObject({ workspaceId: WORKSPACE, view: 'git', repositoryId: 'web' });
    expect((data.workspace as Record<string, unknown>).primaryRepositoryId).toBe(REPO_API);
    expect((data.workspace as Record<string, unknown>).repositories).toEqual([
      { repositoryId: REPO_API, alias: 'api', ref: 'main', access: 'read-write', primary: true, path: 'repos/api' },
      { repositoryId: REPO_WEB, alias: 'web', ref: 'dev', access: 'read-only', primary: false, path: 'repos/web' }
    ]);
    expect((result.content as Array<{ text: string }>)[0]?.text).toContain('2 repositories (api, web)');
  });

  it('rejects a malformed repository selector before reaching the runner', async () => {
    const runner = fakeRunner(() => activeWorkspace());
    const client = await connect(createCloudHarnessServerFactory(runner.client)({ era: 'modern', authInfo } as never));
    const result = await client.callTool({ name: 'workspace_show_ui', arguments: { repositoryId: 'Not_An_Alias' } });
    expect(result.isError).toBe(true);
    expect(runner.calls).toEqual([]);
  });

  it('defaults to the bound workspace on a workspace-bound endpoint, and still honours an explicit workspace', async () => {
    const runner = fakeRunner((call) => activeWorkspace(String(call.input.workspaceId)));
    const factory = createWorkspaceBoundServerFactory(runner.client);
    const client = await connect(factory({ era: 'modern', authInfo: bindWorkspace(authInfo, WORKSPACE as never) } as never));
    const result = await client.callTool({ name: 'workspace_show_ui', arguments: {} });
    expect(runner.calls[0]?.input).toEqual({ workspaceId: WORKSPACE });
    expect(ToolResultSchema.parse(result.structuredContent).data).toMatchObject({ workspaceId: WORKSPACE });
    await client.callTool({ name: 'workspace_show_ui', arguments: { workspaceId: OTHER_WORKSPACE } });
    expect(runner.calls[1]?.input).toEqual({ workspaceId: OTHER_WORKSPACE });
  });

  it("passes the runner's refusal through unchanged, so another owner's workspace stays invisible", async () => {
    const runner = fakeRunner(() => ({ ok: false, message: 'Workspace not found', error: { code: 'NOT_FOUND', message: 'Workspace not found', retryable: false }, truncated: false }));
    const client = await connect(createCloudHarnessServerFactory(runner.client)({ era: 'modern', authInfo } as never));
    const result = await client.callTool({ name: 'workspace_show_ui', arguments: { workspaceId: OTHER_WORKSPACE } });
    expect(result.isError).toBe(true);
    const envelope = ToolResultSchema.parse(result.structuredContent);
    expect(envelope.error?.code).toBe('NOT_FOUND');
    expect(envelope.data).toBeUndefined();
    expect(runner.calls.map((call) => call.operation)).toEqual(['workspace_status']);
  });

  it('refuses unauthenticated sessions before reaching the runner', async () => {
    const runner = fakeRunner(() => activeWorkspace());
    const client = await connect(createCloudHarnessServerFactory(runner.client)({ era: 'modern' } as never));
    const result = await client.callTool({ name: 'workspace_show_ui', arguments: {} });
    expect(result.isError).toBe(true);
    expect(ToolResultSchema.parse(result.structuredContent).error?.code).toBe('AUTHENTICATION_FAILED');
    expect(runner.calls).toEqual([]);
  });

  it('rejects unknown input fields', async () => {
    const runner = fakeRunner(() => activeWorkspace());
    const client = await connect(createCloudHarnessServerFactory(runner.client)({ era: 'modern', authInfo } as never));
    const result = await client.callTool({ name: 'workspace_show_ui', arguments: { command: 'id' } });
    expect(result.isError).toBe(true);
    expect(runner.calls).toEqual([]);
  });
});

describe('workspace explorer view helpers', () => {
  it('renders malicious file contents and names as text only', () => {
    const state = initialExplorerState('files');
    state.phase = 'ready';
    state.files = { path: '.', entries: sortEntries([{ name: MALICIOUS_NAME, type: 'file' }]), cursor: undefined, loading: false, error: null, loaded: true };
    state.preview = { path: MALICIOUS, text: MALICIOUS, totalBytes: MALICIOUS.length, binary: false, cursor: undefined, capped: false, loading: false, error: null };
    const doc = new FakeDocument();
    const root = mountViewNode(doc, renderFiles(state, workspaceExplorerConfig(), noopActions)) as FakeNode;

    expect(doc.created).not.toContain('img');
    expect(doc.created).not.toContain('script');
    expect(root.text).toContain(MALICIOUS);
    expect(root.text).toContain(MALICIOUS_NAME);
    for (const node of root.all()) {
      for (const name of node.attributes.keys()) expect(isSafeAttribute(name), name).toBe(true);
      expect([...node.attributes.keys()].some((name) => /^on|^src$|^href$|^style$/i.test(name))).toBe(false);
    }
  });

  it('drops unsafe tags, attributes, and events from view nodes', () => {
    const doc = new FakeDocument();
    const element = mountViewNode(doc, { tag: 'script', attrs: { onclick: 'x', src: 'https://evil.example', style: 'x', 'aria-label': 'ok' }, on: { load: () => undefined, click: () => undefined }, children: ['x'] }) as FakeNode;
    expect(element.tag).toBe('span');
    expect([...element.attributes.keys()]).toEqual(['aria-label']);
    expect([...element.listeners.keys()]).toEqual(['click']);
  });

  it('renders diff lines as classified text, bounded', () => {
    const state = initialExplorerState('git');
    state.phase = 'ready';
    state.git = { ...state.git, loaded: true, status: `## main\n M ${MALICIOUS}\nR  old.txt -> new.txt\n`, diff: `diff --git a/x b/x\n@@ -1 +1 @@\n-${MALICIOUS}\n+safe\n`, diffBytes: 10 };
    const doc = new FakeDocument();
    const root = mountViewNode(doc, renderGit(state, workspaceExplorerConfig(), noopActions)) as FakeNode;
    expect(root.text).toContain(`-${MALICIOUS}`);
    expect(doc.created).not.toContain('img');
    const lines = root.all().filter((node) => node.attributes.get('class')?.startsWith('line '));
    expect(lines.map((node) => node.attributes.get('class'))).toEqual(['line meta', 'line hunk', 'line del', 'line add']);
    expect(parseGitStatus('## main\nR  old.txt -> new.txt\n', 10).entries).toEqual([{ code: 'R ', path: 'new.txt', untracked: false, openable: true }]);
    expect(diffLines('a\nb\nc\n', 2)).toEqual({ lines: [{ kind: 'ctx', text: 'a' }, { kind: 'ctx', text: 'b' }], omitted: 1 });
  });

  it('unquotes C-quoted status paths and marks untracked entries', () => {
    const status = [
      '## main',
      ' M "caf\\303\\251 menu.txt"',
      '?? "tab\\there"',
      '?? new-dir/',
      'R  "old \\"name\\"" -> "new\\\\name"',
      'R  plain old -> plain new',
      ' M "\u00e9t\u00e9.txt"',
      ' M dash -> literal.txt'
    ].join('\n');
    expect(parseGitStatus(status, 10)).toEqual({
      branch: 'main',
      entries: [
        { code: ' M', path: 'caf\u00e9 menu.txt', untracked: false, openable: true },
        { code: '??', path: 'tab\there', untracked: true, openable: true },
        { code: '??', path: 'new-dir/', untracked: true, openable: true },
        { code: 'R ', path: 'new\\name', untracked: false, openable: true },
        { code: 'R ', path: 'plain new', untracked: false, openable: true },
        { code: ' M', path: '\u00e9t\u00e9.txt', untracked: false, openable: true },
        // Only a rename or copy has an arrow; any other path keeps its literal text.
        { code: ' M', path: 'dash -> literal.txt', untracked: false, openable: true }
      ],
      omitted: 0
    });
    expect(parseGitStatus('## main\n M a\n M b\n M c\n', 2)).toMatchObject({ entries: [{ path: 'a' }, { path: 'b' }], omitted: 1 });
  });

  it('decodes invalid UTF-8 bytes as replacement characters and does not offer to open that path', () => {
    const status = '## main\n?? "bad\\377x"\n M "cut\\303"\n';
    expect(parseGitStatus(status, 10).entries).toEqual([
      { code: '??', path: 'bad\uFFFDx', untracked: true, openable: false },
      { code: ' M', path: 'cut\uFFFD', untracked: false, openable: false }
    ]);
    const state = initialExplorerState('git');
    state.phase = 'ready';
    state.git = { ...state.git, loaded: true, status };
    const doc = new FakeDocument();
    const root = mountViewNode(doc, renderGit(state, workspaceExplorerConfig(), noopActions)) as FakeNode;
    expect(root.text).toContain('bad\uFFFDx');
    expect(root.text).toContain('name is not valid UTF-8');
    expect(root.all().some((node) => node.attributes.get('data-focus-key')?.startsWith('change:'))).toBe(false);
  });

  it('offers a preview for untracked paths and names an empty path-filtered diff', () => {
    const previewed: string[] = [];
    const diffed: string[] = [];
    const actions = { ...noopActions, previewChange: (path: string) => { previewed.push(path); }, diffPath: (path: string) => { diffed.push(path); } };
    const state = initialExplorerState('git');
    state.phase = 'ready';
    state.git = { ...state.git, loaded: true, path: 'src/a.ts', status: '## main\n?? notes.md\n M src/a.ts\n' };
    const doc = new FakeDocument();
    const root = mountViewNode(doc, renderGit(state, workspaceExplorerConfig(), actions)) as FakeNode;
    expect(root.text).toContain('untracked');
    expect(root.text).toContain('No changes for this path in the selected index (unstaged).');
    const buttons = root.all().filter((node) => node.attributes.get('data-focus-key')?.startsWith('change:'));
    expect(buttons.map((node) => node.attributes.get('aria-label'))).toEqual(['Preview untracked notes.md', 'Show diff for src/a.ts']);
    for (const button of buttons) button.click();
    expect(previewed).toEqual(['notes.md']);
    expect(diffed).toEqual(['src/a.ts']);
  });

  it('names only the rendered panel from its tab and moves with arrow, Home, and End keys', () => {
    const selected: Array<[string, boolean | undefined]> = [];
    const actions = { ...noopActions, selectView: (view: string, focus?: boolean) => { selected.push([view, focus]); } };
    const state = initialExplorerState('git');
    const doc = new FakeDocument();
    const nav = mountViewNode(doc, renderTabs(state, ['files', 'git', 'tasks'], actions)) as FakeNode;
    const tabs = nav.all().filter((node) => node.attributes.get('role') === 'tab');
    expect(tabs.map((tab) => tab.attributes.get('aria-controls') ?? null)).toEqual([null, 'panel-git', null]);
    let prevented = 0;
    for (const key of ['ArrowRight', 'ArrowLeft', 'Home', 'End', 'x']) tabs[1]?.fire('keydown', { key, preventDefault: () => { prevented += 1; } });
    expect(selected).toEqual([['tasks', true], ['files', true], ['files', true], ['tasks', true]]);
    expect(prevented).toBe(4);
  });

  it('rejects traversal-shaped entries and malformed results', () => {
    expect(sortEntries([{ name: '../etc', type: 'file' }, { name: 'a/b', type: 'file' }, { name: 'z', type: 'file' }, { name: 'dir', type: 'directory' }, { name: 'x', type: 'socket' }]))
      .toEqual([{ name: 'dir', type: 'directory' }, { name: 'z', type: 'file' }]);
    expect(normalizeToolResult({ structuredContent: { ok: false, error: { code: '<b>', message: 'x'.repeat(900) } } }, 50))
      .toEqual({ ok: false, error: { code: 'INTERNAL_ERROR', message: `${'x'.repeat(49)}…` } });
    expect(normalizeToolResult({ content: [{ type: 'text', text: 'plain' }], isError: true }, 50)).toEqual({ ok: false, error: { code: 'INTERNAL_ERROR', message: 'plain' } });
    expect(normalizeToolResult(null, 50).ok).toBe(false);
    expect(boundedText('a\u0000b\u001bc\nd', 10)).toBe('abc\nd');
  });
});

// ---------------------------------------------------------------- the bundled view against a scripted host

function startBundledView() {
  const doc = new FakeDocument();
  const sent: Array<Record<string, unknown>> = [];
  const listeners: Array<(event: { source: unknown; data: unknown }) => void> = [];
  const parent = { postMessage: (message: unknown) => { sent.push(message as Record<string, unknown>); } };
  const win = {
    document: doc,
    parent,
    addEventListener: (_type: string, listener: (event: { source: unknown; data: unknown }) => void) => { listeners.push(listener); },
    setTimeout: (callback: () => void, ms: number) => setTimeout(callback, ms) as unknown as number,
    clearTimeout: (handle: number) => clearTimeout(handle)
  };
  runInNewContext(workspaceExplorerScript(), { window: win });
  const deliver = (data: unknown, source: unknown = parent) => { for (const listener of listeners) listener({ source, data }); };
  const settle = async () => { for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
  const requests = (method: string) => sent.filter((message) => message.method === method && message.id !== undefined);
  return { doc, sent, deliver, settle, requests };
}

const showResult = (data: unknown) => ({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: { content: [], structuredContent: { ok: true, message: 'ok', data, truncated: false } } });

describe('bundled workspace explorer view', () => {
  it('completes the MCP Apps handshake, then reads only through allowlisted tools bound to the authorized workspace', async () => {
    const view = startBundledView();
    const [init] = view.requests('ui/initialize');
    expect(init?.params).toMatchObject({ protocolVersion: '2026-01-26', appInfo: { name: 'cloud-harness-workspace-explorer' } });
    view.deliver({ jsonrpc: '2.0', id: init?.id, result: { protocolVersion: '2026-01-26', hostContext: { theme: 'dark' } } });
    await view.settle();
    expect(view.sent.some((message) => message.method === 'ui/notifications/initialized')).toBe(true);
    expect(view.doc.documentElement.attributes.get('data-theme')).toBe('dark');

    view.deliver(showResult({ workspaceId: WORKSPACE, view: 'files', workspace: { status: 'ACTIVE', ref: 'main' } }));
    await view.settle();
    const [list] = view.requests('tools/call');
    expect(list?.params).toEqual({ name: 'files_list', arguments: { workspaceId: WORKSPACE, path: '.', limit: 200 } });
    view.deliver({ jsonrpc: '2.0', id: list?.id, result: { content: [], structuredContent: { ok: true, message: 'ok', data: { entries: [{ name: MALICIOUS_NAME, type: 'file' }, { name: MALICIOUS, type: 'file' }] }, truncated: false } } });
    await view.settle();
    expect(view.doc.app.text).toContain(MALICIOUS_NAME);
    expect(view.doc.app.text).not.toContain(MALICIOUS);
    expect(view.doc.created).not.toContain('img');

    const entry = view.doc.app.all().find((node) => node.attributes.get('data-focus-key') === `entry:${MALICIOUS_NAME}`);
    entry?.click();
    await view.settle();
    const calls = view.requests('tools/call').map((message) => (message.params as { name: string }).name);
    expect(calls).toEqual(['files_list', 'files_read']);
    expect(view.requests('tools/call')[1]?.params).toEqual({ name: 'files_read', arguments: { workspaceId: WORKSPACE, path: MALICIOUS_NAME, limit: 65_536 } });
    for (const name of calls) expect(WORKSPACE_EXPLORER_ALLOWED_TOOLS as readonly string[]).toContain(name);
  });

  it('ignores messages that do not come from the host window', async () => {
    const view = startBundledView();
    const [init] = view.requests('ui/initialize');
    view.deliver({ jsonrpc: '2.0', id: init?.id, result: {} }, { attacker: true });
    view.deliver(showResult({ workspaceId: WORKSPACE, workspace: { status: 'ACTIVE' } }), { attacker: true });
    await view.settle();
    expect(view.sent.some((message) => message.method === 'ui/notifications/initialized')).toBe(false);
    expect(view.requests('tools/call')).toEqual([]);
  });

  it('shows explicit expired, closed, and denied states without reading the workspace', async () => {
    for (const [params, expected] of [
      [{ structuredContent: { ok: false, message: 'expired', error: { code: 'EXPIRED', message: 'Workspace lease expired', retryable: false }, truncated: false } }, 'Workspace lease expired'],
      [{ structuredContent: { ok: true, message: 'ok', data: { workspaceId: WORKSPACE, workspace: { status: 'CLOSED' } }, truncated: false } }, 'Workspace closed'],
      [{ structuredContent: { ok: false, message: 'no', error: { code: 'FORBIDDEN', message: 'Not yours', retryable: false }, truncated: false } }, 'Access denied']
    ] as const) {
      const view = startBundledView();
      const [init] = view.requests('ui/initialize');
      view.deliver({ jsonrpc: '2.0', id: init?.id, result: {} });
      await view.settle();
      view.deliver({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params });
      await view.settle();
      expect(view.doc.app.text).toContain(expected);
      expect(view.requests('tools/call')).toEqual([]);
    }
  });

  it('switches to the expired state when a read reports the lease expired mid-session', async () => {
    const view = startBundledView();
    const [init] = view.requests('ui/initialize');
    view.deliver({ jsonrpc: '2.0', id: init?.id, result: {} });
    await view.settle();
    view.deliver(showResult({ workspaceId: WORKSPACE, view: 'tasks', workspace: { status: 'ACTIVE' } }));
    await view.settle();
    const calls = view.requests('tools/call');
    expect(calls.map((message) => (message.params as { name: string }).name).sort()).toEqual(['tasks_graph', 'tasks_list']);
    for (const call of calls) {
      view.deliver({ jsonrpc: '2.0', id: call.id, result: { content: [], structuredContent: { ok: false, message: 'expired', error: { code: 'EXPIRED', message: 'Workspace lease expired', retryable: false }, truncated: false } } });
    }
    await view.settle();
    expect(view.doc.app.text).toContain('Workspace lease expired');
  });

  it('answers resource teardown and reports a missing host', async () => {
    const view = startBundledView();
    view.deliver({ jsonrpc: '2.0', id: 'teardown-1', method: 'ui/resource-teardown', params: {} });
    expect(view.sent).toContainEqual({ jsonrpc: '2.0', id: 'teardown-1', result: {} });
    const [init] = view.requests('ui/initialize');
    view.deliver({ jsonrpc: '2.0', id: init?.id, error: { code: -32601, message: 'no apps here' } });
    await view.settle();
    expect(view.doc.app.text).toContain('This view needs an MCP Apps host');
  });
});

describe('bundled workspace explorer view with repositories, refresh, and re-renders', () => {
  async function ready(data: Record<string, unknown>) {
    const view = startBundledView();
    const [init] = view.requests('ui/initialize');
    view.deliver({ jsonrpc: '2.0', id: init?.id, result: {} });
    await view.settle();
    view.deliver(showResult(data));
    await view.settle();
    return view;
  }
  type BundledView = ReturnType<typeof startBundledView>;
  const answer = (view: BundledView, call: Record<string, unknown> | undefined, envelope: Record<string, unknown>) => {
    view.deliver({ jsonrpc: '2.0', id: call?.id, result: { content: [], structuredContent: { message: 'ok', truncated: false, ...envelope } } });
  };
  const callArgs = (view: BundledView) => view.requests('tools/call').map((message) => message.params as { name: string; arguments: Record<string, unknown> });
  const byFocusKey = (view: BundledView, key: string) => view.doc.app.all().find((node) => node.attributes.get('data-focus-key') === key);
  const repositories = [
    { repositoryId: REPO_API, alias: 'api', ref: 'main', access: 'read-write', primary: true, path: 'repos/api' },
    { repositoryId: REPO_WEB, alias: 'web', ref: 'dev', access: 'read-only', primary: false, path: 'repos/web' }
  ];

  it('passes the primary repository to Git and file reads, and the chosen one after the selector changes', async () => {
    const view = await ready({ workspaceId: WORKSPACE, view: 'git', workspace: { status: 'ACTIVE', primaryRepositoryId: REPO_API, repositories } });
    expect(callArgs(view)).toEqual([
      { name: 'git_status', arguments: { workspaceId: WORKSPACE, repositoryId: REPO_API } },
      { name: 'git_diff', arguments: { workspaceId: WORKSPACE, repositoryId: REPO_API, staged: false, limit: 65_536 } }
    ]);
    const group = view.doc.app.all().find((node) => node.attributes.get('role') === 'group');
    expect(group?.text).toContain('api (primary)');
    expect(byFocusKey(view, `repository:${REPO_API}`)?.attributes.get('aria-pressed')).toBe('true');
    expect(byFocusKey(view, `repository:${REPO_WEB}`)?.attributes.get('aria-pressed')).toBe('false');
    byFocusKey(view, `repository:${REPO_WEB}`)?.click();
    await view.settle();
    expect(callArgs(view).slice(2)).toEqual([
      { name: 'git_status', arguments: { workspaceId: WORKSPACE, repositoryId: REPO_WEB } },
      { name: 'git_diff', arguments: { workspaceId: WORKSPACE, repositoryId: REPO_WEB, staged: false, limit: 65_536 } }
    ]);
    byFocusKey(view, 'tab:files')?.click();
    await view.settle();
    expect(callArgs(view)[4]).toEqual({ name: 'files_list', arguments: { workspaceId: WORKSPACE, repositoryId: REPO_WEB, path: '.', limit: 200 } });
    // Tasks are workspace-wide and never carry a repository.
    byFocusKey(view, 'tab:tasks')?.click();
    await view.settle();
    const taskCalls = callArgs(view).filter((item) => item.name.startsWith('tasks_'));
    expect(taskCalls.length).toBeGreaterThan(0);
    for (const call of taskCalls) expect(call.arguments.repositoryId).toBeUndefined();
  });

  it("shows the runner's refusal for an unknown repository inside the Git panel", async () => {
    const view = await ready({ workspaceId: WORKSPACE, view: 'git', repositoryId: 'nope', workspace: { status: 'ACTIVE', primaryRepositoryId: REPO_API, repositories } });
    const calls = view.requests('tools/call');
    expect(callArgs(view).map((call) => call.arguments.repositoryId)).toEqual(['nope', 'nope']);
    const refusal = { ok: false, error: { code: 'INVALID_INPUT', message: 'repositoryId nope does not name a repository of this workspace; choose one of: api, web', retryable: false } };
    for (const call of calls) answer(view, call, refusal);
    await view.settle();
    expect(view.doc.app.text).toContain('INVALID_INPUT: repositoryId nope does not name a repository of this workspace');
    // The view stays usable: tabs and the repository selector are still there.
    expect(view.doc.app.all().some((node) => node.attributes.get('role') === 'tablist')).toBe(true);
    expect(byFocusKey(view, `repository:${REPO_API}`)).toBeDefined();
  });

  it('resets everything and drops late results when the tool result names another workspace', async () => {
    const view = await ready({ workspaceId: WORKSPACE, view: 'files', workspace: { status: 'ACTIVE' } });
    const [stale] = view.requests('tools/call');
    view.deliver(showResult({ workspaceId: OTHER_WORKSPACE, view: 'files', workspace: { status: 'ACTIVE' } }));
    await view.settle();
    const fresh = view.requests('tools/call')[1];
    expect((fresh?.params as { arguments: Record<string, unknown> }).arguments.workspaceId).toBe(OTHER_WORKSPACE);
    answer(view, stale, { ok: true, data: { entries: [{ name: 'stale.txt', type: 'file' }] } });
    await view.settle();
    expect(view.doc.app.text).not.toContain('stale.txt');
    answer(view, fresh, { ok: true, data: { entries: [{ name: 'fresh.txt', type: 'file' }] } });
    await view.settle();
    expect(view.doc.app.text).toContain('fresh.txt');
    expect(view.doc.app.text).toContain(OTHER_WORKSPACE);
    expect(view.doc.app.text).not.toContain('stale.txt');
  });

  it('reports its size only when the height changes and keeps the scroll offset of a growing preview', async () => {
    const view = await ready({ workspaceId: WORKSPACE, view: 'files', workspace: { status: 'ACTIVE' } });
    const sizes = () => view.sent.filter((message) => message.method === 'ui/notifications/size-changed');
    expect(sizes()).toHaveLength(1);
    answer(view, view.requests('tools/call')[0], { ok: true, data: { entries: [{ name: 'big.txt', type: 'file' }] } });
    await view.settle();
    expect(sizes()).toHaveLength(1);
    byFocusKey(view, 'entry:big.txt')?.click();
    await view.settle();
    answer(view, view.requests('tools/call')[1], { ok: true, data: { content: 'line\n'.repeat(50), totalBytes: 500 }, cursor: 'next', truncated: true });
    await view.settle();
    const pre = () => view.doc.app.all().find((node) => node.tag === 'pre');
    const first = pre();
    expect(first).toBeDefined();
    if (first) first.scrollTop = 120;
    view.doc.documentElement.scrollHeight = 240;
    byFocusKey(view, 'preview:more')?.click();
    await view.settle();
    answer(view, view.requests('tools/call')[2], { ok: true, data: { content: 'more\n', totalBytes: 500 }, truncated: false });
    await view.settle();
    expect(pre()).not.toBe(first);
    expect(pre()?.scrollTop).toBe(120);
    expect(sizes()).toHaveLength(2);
    expect(sizes().at(-1)?.params).toEqual({ height: 240 });
  });

  it('keeps the selection when a later result names no repository, and reloads only when the repository changes', async () => {
    const view = await ready({ workspaceId: WORKSPACE, view: 'files', repositoryId: 'web', workspace: { status: 'ACTIVE', primaryRepositoryId: REPO_API, repositories } });
    expect(callArgs(view)[0]).toEqual({ name: 'files_list', arguments: { workspaceId: WORKSPACE, repositoryId: REPO_WEB, path: '.', limit: 200 } });
    answer(view, view.requests('tools/call')[0], { ok: true, data: { entries: [{ name: 'web-only.txt', type: 'file' }] } });
    await view.settle();
    expect(byFocusKey(view, `repository:${REPO_WEB}`)?.attributes.get('aria-pressed')).toBe('true');

    // Same workspace, no selector: the listing still belongs to web, so nothing is relabelled or reloaded.
    view.deliver(showResult({ workspaceId: WORKSPACE, view: 'files', workspace: { status: 'ACTIVE', primaryRepositoryId: REPO_API, repositories } }));
    await view.settle();
    expect(view.requests('tools/call')).toHaveLength(1);
    expect(byFocusKey(view, `repository:${REPO_WEB}`)?.attributes.get('aria-pressed')).toBe('true');
    expect(view.doc.app.text).toContain('web: /');
    expect(view.doc.app.text).toContain('web-only.txt');

    // The same repository by id is no change; another one resets the tab and reloads it.
    view.deliver(showResult({ workspaceId: WORKSPACE, view: 'files', repositoryId: REPO_WEB, workspace: { status: 'ACTIVE', primaryRepositoryId: REPO_API, repositories } }));
    await view.settle();
    expect(view.requests('tools/call')).toHaveLength(1);
    view.deliver(showResult({ workspaceId: WORKSPACE, view: 'files', repositoryId: 'api', workspace: { status: 'ACTIVE', primaryRepositoryId: REPO_API, repositories } }));
    await view.settle();
    expect(view.doc.app.text).not.toContain('web-only.txt');
    expect(callArgs(view)[1]).toEqual({ name: 'files_list', arguments: { workspaceId: WORKSPACE, repositoryId: REPO_API, path: '.', limit: 200 } });
    expect(byFocusKey(view, `repository:${REPO_API}`)?.attributes.get('aria-pressed')).toBe('true');
  });

  it('falls back to the primary repository when a refresh no longer lists the selected one, and ignores clicks while refreshing', async () => {
    const view = await ready({ workspaceId: WORKSPACE, view: 'git', repositoryId: 'web', workspace: { status: 'ACTIVE', primaryRepositoryId: REPO_API, repositories } });
    for (const call of view.requests('tools/call')) answer(view, call, { ok: true, data: { output: '## dev\n' } });
    await view.settle();
    byFocusKey(view, 'workspace:refresh')?.click();
    await view.settle();
    expect(byFocusKey(view, 'workspace:refresh')?.attributes.has('disabled')).toBe(true);
    byFocusKey(view, 'workspace:refresh')?.click();
    await view.settle();
    const refreshes = view.requests('tools/call').filter((message) => (message.params as { name: string }).name === 'workspace_status');
    expect(refreshes).toHaveLength(1);
    const before = view.requests('tools/call').length;
    answer(view, refreshes[0], { ok: true, data: { workspaceId: WORKSPACE, status: 'ACTIVE', primaryRepositoryId: REPO_API, repositories: [repositories[0], { ...repositories[0], repositoryId: `repo_${'E'.repeat(24)}`, alias: 'docs', primary: false }] } });
    await view.settle();
    expect(byFocusKey(view, 'workspace:refresh')?.attributes.has('disabled')).toBe(false);
    expect(byFocusKey(view, `repository:${REPO_WEB}`)).toBeUndefined();
    expect(byFocusKey(view, `repository:${REPO_API}`)?.attributes.get('aria-pressed')).toBe('true');
    expect(callArgs(view).slice(before)).toEqual([
      { name: 'git_status', arguments: { workspaceId: WORKSPACE, repositoryId: REPO_API } },
      { name: 'git_diff', arguments: { workspaceId: WORKSPACE, repositoryId: REPO_API, staged: false, limit: 65_536 } }
    ]);
  });

  it('shows refresh failures as not found, access denied, or a header error', async () => {
    for (const [code, expected, global] of [
      ['NOT_FOUND', 'Workspace not found', true],
      ['FORBIDDEN', 'Access denied', true],
      ['UNAVAILABLE', 'UNAVAILABLE: runner busy', false]
    ] as const) {
      const view = await ready({ workspaceId: WORKSPACE, view: 'tasks', workspace: { status: 'ACTIVE' } });
      byFocusKey(view, 'workspace:refresh')?.click();
      await view.settle();
      const refresh = view.requests('tools/call').find((message) => (message.params as { name: string }).name === 'workspace_status');
      answer(view, refresh, { ok: false, error: { code, message: 'runner busy', retryable: false } });
      await view.settle();
      expect(view.doc.app.text, code).toContain(expected);
      // A panel-level failure keeps the explorer usable; a global one replaces the tabs with its notice.
      expect(view.doc.app.all().some((node) => node.attributes.get('role') === 'tablist'), code).toBe(!global);
    }
  });

  it('opens an untracked change from the Git tab in the file preview', async () => {
    const view = await ready({ workspaceId: WORKSPACE, view: 'git', workspace: { status: 'ACTIVE' } });
    for (const call of view.requests('tools/call')) answer(view, call, { ok: true, data: { output: (call.params as { name: string }).name === 'git_status' ? '## main\n?? notes.md\n' : '' } });
    await view.settle();
    byFocusKey(view, 'change:notes.md')?.click();
    await view.settle();
    expect(callArgs(view).slice(2)).toEqual([
      { name: 'files_list', arguments: { workspaceId: WORKSPACE, path: '.', limit: 200 } },
      { name: 'files_read', arguments: { workspaceId: WORKSPACE, path: 'notes.md', limit: 65_536 } }
    ]);
    answer(view, view.requests('tools/call')[3], { ok: true, data: { content: 'draft notes', totalBytes: 11 }, truncated: false });
    await view.settle();
    expect(byFocusKey(view, 'tab:files')?.attributes.get('aria-selected')).toBe('true');
    expect(view.doc.app.text).toContain('draft notes');
  });

  it('refreshes the header and repository list through workspace_status', async () => {
    const view = await ready({ workspaceId: WORKSPACE, view: 'files', workspace: { status: 'ACTIVE', ref: 'main' } });
    byFocusKey(view, 'workspace:refresh')?.click();
    await view.settle();
    const refresh = view.requests('tools/call').find((message) => (message.params as { name: string }).name === 'workspace_status');
    expect((refresh?.params as { arguments: unknown }).arguments).toEqual({ workspaceId: WORKSPACE });
    answer(view, refresh, { ok: true, data: { workspaceId: WORKSPACE, status: 'EXPIRED_RECOVERABLE', ref: 'release' } });
    await view.settle();
    expect(view.doc.app.text).toContain('Workspace lease expired');
    expect(view.doc.app.text).toContain('ref release');
  });
});
