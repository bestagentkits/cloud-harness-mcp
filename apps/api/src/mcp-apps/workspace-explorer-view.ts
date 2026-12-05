/**
 * Browser-side code of the workspace explorer MCP App.
 *
 * Every function in `VIEW_FUNCTIONS` is serialized with `Function.prototype.toString` into the
 * bundled HTML, so each one may reference only browser globals, its own parameters, and the other
 * functions in that list: no imports, no module-level constants. The same functions are imported
 * directly by the unit tests, which is what keeps the rendering and escaping rules testable
 * without a browser.
 *
 * Untrusted text (file contents, diffs, paths, task output, server messages) only ever reaches the
 * page as text nodes: rendering builds a small node tree, and `mountViewNode` creates elements from
 * a fixed tag allowlist, sets only allowlisted attributes, and never assigns markup.
 */

export type ViewEvent = { key?: string; preventDefault?: () => void };
export type ViewNode = {
  tag: string;
  attrs: Record<string, string>;
  on: Record<string, (event: ViewEvent) => void>;
  children: Array<ViewNode | string>;
};

export type ViewElement = {
  setAttribute(name: string, value: string): void;
  getAttribute(name: string): string | null;
  appendChild(child: unknown): unknown;
  addEventListener(type: string, listener: (event: ViewEvent) => void): void;
  replaceChildren(...nodes: unknown[]): void;
  focus?(): void;
};
export type ViewDocument = {
  createElement(tag: string): ViewElement;
  createTextNode(text: string): unknown;
  getElementById(id: string): ViewElement | null;
  documentElement: { setAttribute(name: string, value: string): void; scrollHeight?: number };
  activeElement?: { getAttribute?(name: string): string | null } | null;
};
export type ViewWindow = {
  document: ViewDocument;
  parent: { postMessage(message: unknown, targetOrigin: string): void };
  addEventListener(type: 'message', listener: (event: { source: unknown; data: unknown }) => void): void;
  setTimeout(callback: () => void, ms: number): number;
  clearTimeout(handle: number): void;
};

export type ViewConfig = {
  version: string;
  protocolVersion: string;
  requestTimeoutMs: number;
  allowedTools: readonly string[];
  views: readonly string[];
  limits: {
    listPageSize: number;
    maxListEntries: number;
    previewPageBytes: number;
    maxPreviewChars: number;
    diffPageBytes: number;
    maxDiffChars: number;
    maxDiffLines: number;
    taskPageSize: number;
    maxTaskOutputChars: number;
    maxMessageChars: number;
  };
};

export type ViewFailure = { code: string; message: string };
export type ViewToolResult =
  | { ok: true; data: unknown; cursor: string | undefined; truncated: boolean }
  | { ok: false; error: ViewFailure };

type Rec = Record<string, unknown>;

/** Creates a view node; `children` may mix nodes and plain text, which is always rendered as text. */
export function h(tag: string, attrs?: Record<string, string> | null, children?: Array<ViewNode | string | null | undefined | false>, on?: Record<string, (event: ViewEvent) => void>): ViewNode {
  const kept: Array<ViewNode | string> = [];
  for (const child of children ?? []) if (child !== null && child !== undefined && child !== false) kept.push(child);
  return { tag, attrs: attrs ?? {}, on: on ?? {}, children: kept };
}

/** Attributes the view may set. Event-handler, URL, and style attributes are never set. */
export function isSafeAttribute(name: string): boolean {
  return /^(class|id|role|tabindex|type|title|for|disabled|hidden|lang|aria-[a-z]+(-[a-z]+)*|data-[a-z]+(-[a-z]+)*)$/.test(name);
}

export function isSafeTag(tag: string): boolean {
  return /^(div|span|button|ul|ol|li|pre|code|p|h1|h2|h3|nav|main|header|section|strong|small|label|input|dl|dt|dd)$/.test(tag);
}

/**
 * Builds DOM elements from a view node. Text children become text nodes; unknown tags fall back to
 * `span`; unsafe attributes and events are dropped. Elements carrying `data-focus-key` are recorded
 * so a re-render can restore keyboard focus without building a selector from untrusted text.
 */
export function mountViewNode(doc: ViewDocument, node: ViewNode | string, focusable?: Map<string, ViewElement>): unknown {
  if (typeof node === 'string') return doc.createTextNode(node);
  const element = doc.createElement(isSafeTag(node.tag) ? node.tag : 'span');
  for (const name of Object.keys(node.attrs)) {
    const value = node.attrs[name];
    if (typeof value === 'string' && isSafeAttribute(name)) element.setAttribute(name, value);
  }
  for (const type of Object.keys(node.on)) {
    const listener = node.on[type];
    if (listener && /^(click|keydown|change)$/.test(type)) element.addEventListener(type, listener);
  }
  const focusKey = node.attrs['data-focus-key'];
  if (focusable && typeof focusKey === 'string') focusable.set(focusKey, element);
  for (const child of node.children) element.appendChild(mountViewNode(doc, child, focusable));
  return element;
}

/** Bounded, single-paragraph text from an untrusted value; control characters other than tab and newline are dropped. */
export function boundedText(value: unknown, maxChars: number): string {
  const text = typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value);
  let cleaned = '';
  for (const char of text) {
    const code = char.charCodeAt(0);
    if ((code < 0x20 && code !== 0x09 && code !== 0x0a) || code === 0x7f) continue;
    cleaned += char;
  }
  return cleaned.length > maxChars ? cleaned.slice(0, Math.max(0, maxChars - 1)) + '…' : cleaned;
}

/** Reads a host `tools/call` result into the Cloud Harness result envelope; anything else is a failure. */
export function normalizeToolResult(raw: unknown, maxChars: number): ViewToolResult {
  const fail = (code: string, message: string): ViewToolResult => ({ ok: false, error: { code, message: boundedText(message, maxChars) } });
  if (!raw || typeof raw !== 'object') return fail('INTERNAL_ERROR', 'The host returned no result.');
  const result = raw as Rec;
  const envelope = result.structuredContent;
  if (envelope && typeof envelope === 'object' && typeof (envelope as Rec).ok === 'boolean') {
    const value = envelope as Rec;
    if (value.ok === true) {
      return { ok: true, data: value.data, cursor: typeof value.cursor === 'string' ? value.cursor : undefined, truncated: value.truncated === true };
    }
    const error = value.error && typeof value.error === 'object' ? value.error as Rec : {};
    const code = typeof error.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.code) ? error.code : 'INTERNAL_ERROR';
    const message = typeof error.message === 'string' && error.message ? error.message : typeof value.message === 'string' && value.message ? value.message : 'The tool call failed.';
    return fail(code, message);
  }
  const content = Array.isArray(result.content) ? result.content as unknown[] : [];
  const first = content.find((item) => item && typeof item === 'object' && (item as Rec).type === 'text') as Rec | undefined;
  const text = first && typeof first.text === 'string' ? first.text : '';
  return fail('INTERNAL_ERROR', result.isError === true && text ? text : 'The tool returned no structured result.');
}

/** Maps an error code onto the state the whole view shows; anything else stays a panel-level error. */
export function classifyFailure(code: string): 'expired' | 'missing' | 'denied' | 'error' {
  switch (code) {
    case 'EXPIRED': return 'expired';
    case 'NOT_FOUND': return 'missing';
    case 'FORBIDDEN':
    case 'AUTHENTICATION_FAILED':
    case 'AUTHORIZATION_REQUIRED': return 'denied';
    default: return 'error';
  }
}

/** Lifecycle state of a workspace record: only an active workspace is browsable. */
export function workspacePhase(status: unknown): 'ready' | 'expired' | 'closed' | 'unavailable' {
  switch (status) {
    case 'ACTIVE': return 'ready';
    case 'EXPIRED_RECOVERABLE': return 'expired';
    case 'CLOSED':
    case 'FAILED': return 'closed';
    default: return 'unavailable';
  }
}

export function joinPath(directory: string, name: string): string {
  return directory === '.' || directory === '' ? name : `${directory}/${name}`;
}

export function parentPath(path: string): string {
  const index = path.lastIndexOf('/');
  return index <= 0 ? '.' : path.slice(0, index);
}

export type ExplorerEntry = { name: string; type: 'file' | 'directory' | 'symlink' };

/** Valid directory entries only, directories first, then by name. */
export function sortEntries(entries: unknown): ExplorerEntry[] {
  if (!Array.isArray(entries)) return [];
  const valid: ExplorerEntry[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const { name, type } = entry as Rec;
    if (typeof name !== 'string' || !name || name.includes('/') || name === '.' || name === '..') continue;
    if (type !== 'file' && type !== 'directory' && type !== 'symlink') continue;
    valid.push({ name, type });
  }
  return valid.sort((left, right) => (left.type === 'directory' ? 0 : 1) - (right.type === 'directory' ? 0 : 1) || (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
}

/** Parses `git status --short --branch` output into a branch line and bounded change entries. */
export function parseGitStatus(output: unknown, maxEntries: number): { branch: string; entries: Array<{ code: string; path: string }>; omitted: number } {
  const lines = typeof output === 'string' ? output.split('\n') : [];
  let branch = '';
  const entries: Array<{ code: string; path: string }> = [];
  let omitted = 0;
  for (const line of lines) {
    if (!line) continue;
    if (line.startsWith('## ')) {
      branch = line.slice(3);
      continue;
    }
    if (line.length < 4) continue;
    if (entries.length >= maxEntries) {
      omitted += 1;
      continue;
    }
    // A rename reads `old -> new`; the diff is requested for the new path.
    const path = line.slice(3);
    const arrow = path.indexOf(' -> ');
    entries.push({ code: line.slice(0, 2), path: arrow >= 0 ? path.slice(arrow + 4) : path });
  }
  return { branch, entries, omitted };
}

export type DiffLine = { kind: 'meta' | 'hunk' | 'add' | 'del' | 'ctx'; text: string };

export function classifyDiffLine(line: string): DiffLine['kind'] {
  if (line.startsWith('diff ') || line.startsWith('index ') || line.startsWith('+++') || line.startsWith('---')) return 'meta';
  if (line.startsWith('@@')) return 'hunk';
  if (line.startsWith('+')) return 'add';
  if (line.startsWith('-')) return 'del';
  return 'ctx';
}

/** Splits diff text into at most `maxLines` classified lines and counts the rest. */
export function diffLines(text: string, maxLines: number): { lines: DiffLine[]; omitted: number } {
  const all = text ? text.split('\n') : [];
  if (all.length > 0 && all[all.length - 1] === '') all.pop();
  const lines = all.slice(0, maxLines).map((line) => ({ kind: classifyDiffLine(line), text: line }));
  return { lines, omitted: Math.max(0, all.length - lines.length) };
}

/** Appends a page to text kept in memory, stopping at `maxChars`. */
export function appendBounded(current: string, next: unknown, maxChars: number): { text: string; capped: boolean } {
  const addition = typeof next === 'string' ? next : '';
  const combined = current + addition;
  return combined.length > maxChars ? { text: combined.slice(0, maxChars), capped: true } : { text: combined, capped: false };
}

export type ExplorerTask = { id: string; name: string; status: string; exitCode: string; error: string; dependsOn: string[] };

/** Valid task summaries from tasks_list or tasks_graph nodes. */
export function readTasks(value: unknown, maxChars: number): ExplorerTask[] {
  if (!Array.isArray(value)) return [];
  const tasks: ExplorerTask[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const task = item as Rec;
    if (typeof task.id !== 'string' || typeof task.status !== 'string') continue;
    tasks.push({
      id: boundedText(task.id, 128),
      name: boundedText(typeof task.name === 'string' ? task.name : '', maxChars),
      status: boundedText(task.status, 32),
      exitCode: typeof task.exitCode === 'number' ? String(task.exitCode) : '',
      error: boundedText([task.errorCode, task.errorMessage].filter((part) => typeof part === 'string' && part).join(': '), maxChars),
      dependsOn: Array.isArray(task.dependsOn) ? (task.dependsOn as unknown[]).filter((id): id is string => typeof id === 'string').map((id) => boundedText(id, 128)) : []
    });
  }
  return tasks;
}

export function statusTone(status: string): string {
  switch (status) {
    case 'completed':
    case 'succeeded':
    case 'ACTIVE': return 'tone-ok';
    case 'failed':
    case 'FAILED':
    case 'CLOSED': return 'tone-bad';
    case 'running':
    case 'queued': return 'tone-busy';
    default: return 'tone-muted';
  }
}

export type ExplorerState = {
  phase: 'connecting' | 'waiting' | 'no-host' | 'ready' | 'expired' | 'closed' | 'unavailable' | 'missing' | 'denied' | 'error';
  failure: ViewFailure | null;
  view: string;
  workspaceId: string;
  workspace: { status: string; ref: string; repositoryUrl: string; expiresAt: string; warnings: string[] };
  files: { path: string; entries: ExplorerEntry[]; cursor: string | undefined; loading: boolean; error: ViewFailure | null; loaded: boolean };
  preview: { path: string; text: string; totalBytes: number; binary: boolean; cursor: string | undefined; capped: boolean; loading: boolean; error: ViewFailure | null } | null;
  git: { staged: boolean; path: string; status: string; diff: string; diffBytes: number; cursor: string | undefined; capped: boolean; loading: boolean; error: ViewFailure | null; loaded: boolean };
  tasks: { list: ExplorerTask[]; graph: ExplorerTask[]; edges: number; cursor: string | undefined; loading: boolean; error: ViewFailure | null; loaded: boolean };
  task: { id: string; status: string; output: string; cursor: string | undefined; truncated: boolean; capped: boolean; loading: boolean; error: ViewFailure | null } | null;
};

export function initialExplorerState(view: string): ExplorerState {
  return {
    phase: 'connecting',
    failure: null,
    view,
    workspaceId: '',
    workspace: { status: '', ref: '', repositoryUrl: '', expiresAt: '', warnings: [] },
    files: { path: '.', entries: [], cursor: undefined, loading: false, error: null, loaded: false },
    preview: null,
    git: { staged: false, path: '', status: '', diff: '', diffBytes: 0, cursor: undefined, capped: false, loading: false, error: null, loaded: false },
    tasks: { list: [], graph: [], edges: 0, cursor: undefined, loading: false, error: null, loaded: false },
    task: null
  };
}

export type ExplorerActions = {
  selectView(view: string): void;
  openDirectory(path: string): void;
  openFile(path: string): void;
  moreEntries(): void;
  morePreview(): void;
  refreshGit(): void;
  toggleStaged(): void;
  diffPath(path: string): void;
  moreDiff(): void;
  refreshTasks(): void;
  moreTasks(): void;
  selectTask(id: string): void;
  moreTaskOutput(): void;
};

export function renderNotice(title: string, detail: string, tone: string): ViewNode {
  return h('section', { class: `notice ${tone}`, role: 'status', 'aria-live': 'polite' }, [h('h2', null, [title]), detail ? h('p', null, [detail]) : null]);
}

export function renderPanelError(error: ViewFailure | null): ViewNode | null {
  return error ? h('p', { class: 'panel-error', role: 'alert' }, [`${error.code}: ${error.message}`]) : null;
}

export function renderButton(label: string, onClick: () => void, focusKey: string, extra?: Record<string, string>): ViewNode {
  return h('button', { type: 'button', 'data-focus-key': focusKey, ...(extra ?? {}) }, [label], { click: () => onClick() });
}

export function renderPhaseNotice(state: ExplorerState): ViewNode | null {
  const failure = state.failure ? `${state.failure.code}: ${state.failure.message}` : '';
  switch (state.phase) {
    case 'connecting': return renderNotice('Connecting to the host…', 'Waiting for the MCP Apps host to start this view.', 'tone-muted');
    case 'waiting': return renderNotice('Opening the workspace…', 'Waiting for the workspace_show_ui result.', 'tone-muted');
    case 'no-host': return renderNotice('This view needs an MCP Apps host', 'Use files_list, git_status, git_diff, and tasks_list directly in clients without inline apps.', 'tone-bad');
    case 'expired': return renderNotice('Workspace lease expired', failure || 'The workspace is in its recoverable grace state. Ask the agent to run workspace_recover or open a new workspace.', 'tone-bad');
    case 'closed': return renderNotice('Workspace closed', failure || 'This workspace was closed and can no longer be browsed. Open a new workspace to continue.', 'tone-bad');
    case 'unavailable': return renderNotice('Workspace unavailable', failure || 'The workspace is not active right now.', 'tone-bad');
    case 'missing': return renderNotice('Workspace not found', failure || 'No workspace you own matches this request.', 'tone-bad');
    case 'denied': return renderNotice('Access denied', failure || 'This session may not read the workspace.', 'tone-bad');
    case 'error': return renderNotice('Something went wrong', failure || 'The workspace could not be read.', 'tone-bad');
    default: return null;
  }
}

export function renderHeader(state: ExplorerState): ViewNode {
  const ws = state.workspace;
  return h('header', { class: 'header' }, [
    h('h1', null, ['Workspace explorer']),
    state.workspaceId ? h('p', { class: 'meta' }, [
      h('code', null, [state.workspaceId]),
      ws.status ? h('span', { class: `badge ${statusTone(ws.status)}` }, [ws.status]) : null,
      ws.ref ? h('span', null, [`ref ${ws.ref}`]) : null,
      ws.expiresAt ? h('span', null, [`lease until ${ws.expiresAt}`]) : null
    ]) : null,
    ws.repositoryUrl ? h('p', { class: 'meta' }, [ws.repositoryUrl]) : null,
    ...ws.warnings.map((warning) => h('p', { class: 'warning', role: 'note' }, [warning]))
  ]);
}

export function renderTabs(state: ExplorerState, views: readonly string[], actions: ExplorerActions): ViewNode {
  const labels: Record<string, string> = { files: 'Files', git: 'Git', tasks: 'Tasks' };
  const move = (event: ViewEvent, index: number) => {
    const offset = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
    if (!offset) return;
    event.preventDefault?.();
    const next = views[(index + offset + views.length) % views.length];
    if (next) actions.selectView(next);
  };
  return h('nav', { role: 'tablist', 'aria-label': 'Workspace views' }, views.map((view, index) => h('button', {
    type: 'button',
    role: 'tab',
    id: `tab-${view}`,
    'aria-selected': String(state.view === view),
    'aria-controls': `panel-${view}`,
    tabindex: state.view === view ? '0' : '-1',
    'data-focus-key': `tab:${view}`
  }, [labels[view] ?? view], { click: () => actions.selectView(view), keydown: (event) => move(event, index) })));
}

export function renderFiles(state: ExplorerState, config: ViewConfig, actions: ExplorerActions): ViewNode {
  const files = state.files;
  const preview = state.preview;
  return h('section', { class: 'panel', role: 'tabpanel', id: 'panel-files', 'aria-labelledby': 'tab-files' }, [
    h('div', { class: 'toolbar' }, [
      h('strong', null, [files.path === '.' ? '/' : `/${files.path}`]),
      files.path !== '.' ? renderButton('Up', () => actions.openDirectory(parentPath(files.path)), 'files:up') : null,
      renderButton('Refresh', () => actions.openDirectory(files.path), 'files:refresh')
    ]),
    renderPanelError(files.error),
    files.loading && files.entries.length === 0 ? h('p', { class: 'muted', role: 'status' }, ['Loading…']) : null,
    files.loaded && !files.error && files.entries.length === 0 ? h('p', { class: 'muted' }, ['This directory is empty.']) : null,
    files.entries.length > 0 ? h('ul', { class: 'tree', 'aria-label': 'Directory entries' }, files.entries.map((entry) => {
      const path = joinPath(files.path, entry.name);
      const label = entry.type === 'directory' ? `${entry.name}/` : entry.type === 'symlink' ? `${entry.name} →` : entry.name;
      return h('li', null, [renderButton(label, () => (entry.type === 'directory' ? actions.openDirectory(path) : actions.openFile(path)), `entry:${path}`, {
        class: `entry entry-${entry.type}`,
        'aria-label': `${entry.type} ${entry.name}`
      })]);
    })) : null,
    files.cursor && files.entries.length < config.limits.maxListEntries ? renderButton(files.loading ? 'Loading…' : 'Load more entries', actions.moreEntries, 'files:more') : null,
    files.cursor && files.entries.length >= config.limits.maxListEntries ? h('p', { class: 'muted' }, [`Showing the first ${config.limits.maxListEntries} entries. Ask the agent for the rest with files_list.`]) : null,
    preview ? h('div', { class: 'preview', 'aria-label': 'File preview' }, [
      h('h2', null, [preview.path]),
      renderPanelError(preview.error),
      preview.loading && !preview.text ? h('p', { class: 'muted', role: 'status' }, ['Loading…']) : null,
      preview.binary ? h('p', { class: 'muted' }, [`Binary file (${preview.totalBytes} bytes): preview withheld.`]) : null,
      !preview.binary && preview.text ? h('pre', { class: 'code', tabindex: '0', 'aria-label': `Contents of ${preview.path}` }, [preview.text]) : null,
      !preview.binary && !preview.loading && !preview.error && !preview.text ? h('p', { class: 'muted' }, ['Empty file.']) : null,
      !preview.binary ? h('p', { class: 'muted' }, [`${preview.text.length} characters shown of ${preview.totalBytes} bytes.`]) : null,
      preview.cursor && !preview.capped && !preview.binary ? renderButton(preview.loading ? 'Loading…' : 'Load more', actions.morePreview, 'preview:more') : null,
      preview.capped ? h('p', { class: 'muted' }, ['Preview limit reached. Ask the agent to read the rest with files_read.']) : null
    ]) : null
  ]);
}

export function renderGit(state: ExplorerState, config: ViewConfig, actions: ExplorerActions): ViewNode {
  const git = state.git;
  const status = parseGitStatus(git.status, config.limits.maxListEntries);
  const diff = diffLines(git.diff, config.limits.maxDiffLines);
  return h('section', { class: 'panel', role: 'tabpanel', id: 'panel-git', 'aria-labelledby': 'tab-git' }, [
    h('div', { class: 'toolbar' }, [
      renderButton('Refresh', actions.refreshGit, 'git:refresh'),
      renderButton(git.staged ? 'Showing staged' : 'Showing unstaged', actions.toggleStaged, 'git:staged', { 'aria-pressed': String(git.staged) }),
      git.path ? renderButton('All changes', () => actions.diffPath(''), 'git:all') : null
    ]),
    renderPanelError(git.error),
    git.loading && !git.loaded ? h('p', { class: 'muted', role: 'status' }, ['Loading…']) : null,
    status.branch ? h('p', { class: 'meta' }, [h('strong', null, ['Branch ']), status.branch]) : null,
    git.loaded && status.entries.length === 0 && !git.error ? h('p', { class: 'muted' }, ['Working tree clean.']) : null,
    status.entries.length > 0 ? h('ul', { class: 'changes', 'aria-label': 'Changed paths' }, status.entries.map((entry) => h('li', null, [
      h('code', { class: 'status-code' }, [entry.code]),
      renderButton(entry.path, () => actions.diffPath(entry.path), `change:${entry.path}`, { class: 'entry', 'aria-label': `Show diff for ${entry.path}` })
    ]))) : null,
    status.omitted > 0 ? h('p', { class: 'muted' }, [`${status.omitted} more changed paths not shown.`]) : null,
    h('h2', null, [git.path ? `Diff of ${git.path}` : git.staged ? 'Staged diff' : 'Unstaged diff']),
    git.loaded && !git.diff && !git.error ? h('p', { class: 'muted' }, [git.staged ? 'No staged changes.' : 'No unstaged changes.']) : null,
    diff.lines.length > 0 ? h('pre', { class: 'code diff', tabindex: '0', 'aria-label': 'Diff' }, diff.lines.map((line) => h('span', { class: `line ${line.kind}` }, [line.text, '\n']))) : null,
    diff.omitted > 0 ? h('p', { class: 'muted' }, [`${diff.omitted} more diff lines not rendered.`]) : null,
    git.diff ? h('p', { class: 'muted' }, [`${git.diffBytes} bytes of diff loaded.`]) : null,
    git.cursor && !git.capped ? renderButton(git.loading ? 'Loading…' : 'Load more diff', actions.moreDiff, 'git:more') : null,
    git.capped ? h('p', { class: 'muted' }, ['Diff limit reached. Narrow it by choosing a path, or ask the agent to page git_diff.']) : null
  ]);
}

export function renderTasks(state: ExplorerState, actions: ExplorerActions): ViewNode {
  const tasks = state.tasks;
  const task = state.task;
  const names = new Map(tasks.graph.map((node) => [node.id, node.name || node.id]));
  return h('section', { class: 'panel', role: 'tabpanel', id: 'panel-tasks', 'aria-labelledby': 'tab-tasks' }, [
    h('div', { class: 'toolbar' }, [renderButton('Refresh', actions.refreshTasks, 'tasks:refresh')]),
    renderPanelError(tasks.error),
    tasks.loading && !tasks.loaded ? h('p', { class: 'muted', role: 'status' }, ['Loading…']) : null,
    tasks.loaded && tasks.list.length === 0 && !tasks.error ? h('p', { class: 'muted' }, ['No managed tasks in this workspace.']) : null,
    tasks.list.length > 0 ? h('ul', { class: 'tasks', 'aria-label': 'Managed tasks' }, tasks.list.map((item) => h('li', null, [
      renderButton(item.name || item.id, () => actions.selectTask(item.id), `task:${item.id}`, { class: 'entry', 'aria-label': `Task ${item.name || item.id}, ${item.status}` }),
      h('span', { class: `badge ${statusTone(item.status)}` }, [item.status]),
      item.exitCode ? h('small', null, [`exit ${item.exitCode}`]) : null,
      item.error ? h('small', { class: 'tone-bad' }, [item.error]) : null
    ]))) : null,
    tasks.cursor ? renderButton('Load more tasks', actions.moreTasks, 'tasks:more') : null,
    tasks.graph.some((node) => node.dependsOn.length > 0) ? h('div', { class: 'graph', 'aria-label': 'Task dependencies' }, [
      h('h2', null, [`Dependency graph (${tasks.edges} edges)`]),
      h('ul', null, tasks.graph.filter((node) => node.dependsOn.length > 0).map((node) => h('li', null, [
        h('strong', null, [node.name || node.id]),
        ' waits for ',
        node.dependsOn.map((id) => names.get(id) ?? id).join(', ')
      ])))
    ]) : null,
    task ? h('div', { class: 'preview', 'aria-label': 'Task output' }, [
      h('h2', null, [`Task ${task.id}`]),
      task.status ? h('span', { class: `badge ${statusTone(task.status)}` }, [task.status]) : null,
      renderPanelError(task.error),
      task.loading && !task.output ? h('p', { class: 'muted', role: 'status' }, ['Loading…']) : null,
      task.output ? h('pre', { class: 'code', tabindex: '0', 'aria-label': 'Task output' }, [task.output]) : null,
      !task.loading && !task.error && !task.output ? h('p', { class: 'muted' }, ['No output yet.']) : null,
      !task.capped ? renderButton(task.truncated ? 'Load more output' : 'Fetch new output', actions.moreTaskOutput, 'task:more') : null,
      task.capped ? h('p', { class: 'muted' }, ['Output limit reached. Ask the agent to page tasks_status.']) : null
    ]) : null
  ]);
}

export function renderExplorer(state: ExplorerState, config: ViewConfig, actions: ExplorerActions): ViewNode {
  const notice = renderPhaseNotice(state);
  const panel = state.view === 'git' ? renderGit(state, config, actions) : state.view === 'tasks' ? renderTasks(state, actions) : renderFiles(state, config, actions);
  return h('main', { class: 'explorer' }, [renderHeader(state), notice ?? renderTabs(state, config.views, actions), notice ? null : panel]);
}

/** Starts the view: the host bridge, the state machine, and rendering. */
export function startWorkspaceExplorer(win: ViewWindow, config: ViewConfig): void {
  const doc = win.document;
  const root = doc.getElementById('app');
  if (!root) return;
  const limits = config.limits;
  const allowed = new Set(config.allowedTools);
  const state = initialExplorerState(config.views[0] ?? 'files');
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void; timer: number }>();
  const generation = { files: 0, preview: 0, git: 0, tasks: 0, task: 0 };
  let nextId = 1;
  let initialized = false;

  const post = (message: unknown) => win.parent.postMessage(message, '*');
  const notify = (method: string, params?: unknown) => post(params === undefined ? { jsonrpc: '2.0', method } : { jsonrpc: '2.0', method, params });
  const request = (method: string, params: unknown) => new Promise<unknown>((resolve, reject) => {
    const id = nextId++;
    const timer = win.setTimeout(() => {
      pending.delete(id);
      reject(new Error('The host did not answer in time.'));
    }, config.requestTimeoutMs);
    pending.set(id, { resolve, reject, timer });
    post({ jsonrpc: '2.0', id, method, params });
  });

  const callTool = async (name: string, args: Record<string, unknown>): Promise<ViewToolResult> => {
    if (!allowed.has(name)) return { ok: false, error: { code: 'FORBIDDEN', message: 'This view does not call that tool.' } };
    const scoped = state.workspaceId ? { ...args, workspaceId: state.workspaceId } : args;
    try {
      return normalizeToolResult(await request('tools/call', { name, arguments: scoped }), limits.maxMessageChars);
    } catch (error) {
      return { ok: false, error: { code: 'UNAVAILABLE', message: boundedText(error instanceof Error ? error.message : 'The host could not call the tool.', limits.maxMessageChars) } };
    }
  };

  const render = () => {
    const active = doc.activeElement;
    const focusKey = active && typeof active.getAttribute === 'function' ? active.getAttribute('data-focus-key') : null;
    const focusable = new Map<string, ViewElement>();
    root.replaceChildren(mountViewNode(doc, renderExplorer(state, config, actions), focusable));
    if (focusKey) focusable.get(focusKey)?.focus?.();
    if (initialized) notify('ui/notifications/size-changed', { height: doc.documentElement.scrollHeight ?? 0 });
  };

  /** Returns true when the failure ended the whole session (expired or revoked), which the view then shows. */
  const failedGlobally = (error: ViewFailure): boolean => {
    const kind = classifyFailure(error.code);
    if (kind !== 'expired' && kind !== 'denied') return false;
    state.phase = kind;
    state.failure = error;
    return true;
  };

  const loadEntries = async (path: string, append: boolean) => {
    const token = ++generation.files;
    const files = state.files;
    state.files = { path, entries: append ? files.entries : [], cursor: append ? files.cursor : undefined, loading: true, error: null, loaded: append && files.loaded };
    render();
    const input: Record<string, unknown> = { path, limit: limits.listPageSize };
    if (append && files.cursor) input.cursor = files.cursor;
    const result = await callTool('files_list', input);
    if (token !== generation.files) return;
    if (!result.ok) {
      if (!failedGlobally(result.error)) state.files = { ...state.files, loading: false, error: result.error, loaded: true };
    } else {
      const entries = sortEntries((result.data as Rec | undefined)?.entries);
      const combined = (append ? state.files.entries.concat(entries) : entries).slice(0, limits.maxListEntries);
      state.files = { path, entries: combined, cursor: result.cursor, loading: false, error: null, loaded: true };
    }
    render();
  };

  const loadPreview = async (path: string, append: boolean) => {
    const token = ++generation.preview;
    const previous = state.preview;
    const base = append && previous && previous.path === path ? previous : { path, text: '', totalBytes: 0, binary: false, cursor: undefined, capped: false, loading: false, error: null };
    state.preview = { ...base, loading: true, error: null };
    render();
    const input: Record<string, unknown> = { path, limit: limits.previewPageBytes };
    if (append && base.cursor) input.cursor = base.cursor;
    const result = await callTool('files_read', input);
    if (token !== generation.preview || !state.preview) return;
    if (!result.ok) {
      if (!failedGlobally(result.error)) state.preview = { ...state.preview, loading: false, error: result.error };
    } else {
      const data = (result.data ?? {}) as Rec;
      const binary = data.binary === true;
      const appended = binary ? { text: '', capped: false } : appendBounded(base.text, data.content, limits.maxPreviewChars);
      state.preview = {
        path,
        text: appended.text,
        totalBytes: typeof data.totalBytes === 'number' ? data.totalBytes : 0,
        binary,
        cursor: result.truncated ? result.cursor : undefined,
        capped: appended.capped,
        loading: false,
        error: null
      };
    }
    render();
  };

  const loadGit = async (append: boolean) => {
    const token = ++generation.git;
    const git = state.git;
    state.git = append ? { ...git, loading: true, error: null } : { ...git, diff: '', diffBytes: 0, cursor: undefined, capped: false, loading: true, error: null };
    render();
    const diffInput: Record<string, unknown> = { staged: git.staged, limit: limits.diffPageBytes };
    if (git.path) diffInput.path = git.path;
    if (append && git.cursor) diffInput.cursor = git.cursor;
    const [status, diff] = await Promise.all([
      append ? Promise.resolve<ViewToolResult | null>(null) : callTool('git_status', {}),
      callTool('git_diff', diffInput)
    ]);
    if (token !== generation.git) return;
    let error: ViewFailure | null = null;
    let next = { ...state.git };
    if (status) {
      if (status.ok) next.status = boundedText(((status.data ?? {}) as Rec).output, limits.maxDiffChars);
      else error = status.error;
    }
    if (diff.ok) {
      const data = (diff.data ?? {}) as Rec;
      const appended = appendBounded(append ? next.diff : '', data.output, limits.maxDiffChars);
      next = {
        ...next,
        diff: appended.text,
        diffBytes: (append ? next.diffBytes : 0) + (typeof data.bytesReturned === 'number' ? data.bytesReturned : 0),
        cursor: diff.truncated ? diff.cursor : undefined,
        capped: appended.capped
      };
    } else {
      error = diff.error;
    }
    if (error && failedGlobally(error)) {
      render();
      return;
    }
    state.git = { ...next, loading: false, error, loaded: true };
    render();
  };

  const loadTasks = async (append: boolean) => {
    const token = ++generation.tasks;
    const tasks = state.tasks;
    state.tasks = { ...tasks, loading: true, error: null };
    render();
    const listInput: Record<string, unknown> = { limit: limits.taskPageSize };
    if (append && tasks.cursor) listInput.cursor = tasks.cursor;
    const [list, graph] = await Promise.all([
      callTool('tasks_list', listInput),
      append ? Promise.resolve<ViewToolResult | null>(null) : callTool('tasks_graph', {})
    ]);
    if (token !== generation.tasks) return;
    const error = !list.ok ? list.error : graph && !graph.ok ? graph.error : null;
    if (error && failedGlobally(error)) {
      render();
      return;
    }
    const next = { ...state.tasks, loading: false, error, loaded: true };
    if (list.ok) {
      const page = readTasks(((list.data ?? {}) as Rec).tasks, limits.maxMessageChars);
      next.list = append ? next.list.concat(page) : page;
      next.cursor = list.cursor;
    }
    if (graph && graph.ok) {
      const data = (graph.data ?? {}) as Rec;
      next.graph = readTasks(data.nodes, limits.maxMessageChars);
      next.edges = Array.isArray(data.edges) ? data.edges.length : 0;
    }
    state.tasks = next;
    render();
  };

  const loadTask = async (id: string, append: boolean) => {
    const token = ++generation.task;
    const previous = state.task;
    const base = append && previous && previous.id === id ? previous : { id, status: '', output: '', cursor: undefined, truncated: false, capped: false, loading: false, error: null };
    state.task = { ...base, loading: true, error: null };
    render();
    const input: Record<string, unknown> = { taskId: id };
    if (append && base.cursor) input.cursor = base.cursor;
    const result = await callTool('tasks_status', input);
    if (token !== generation.task || !state.task) return;
    if (!result.ok) {
      if (!failedGlobally(result.error)) state.task = { ...state.task, loading: false, error: result.error };
    } else {
      const data = (result.data ?? {}) as Rec;
      const appended = appendBounded(base.output, data.output, limits.maxTaskOutputChars);
      state.task = {
        id,
        status: boundedText(data.status, 32),
        output: appended.text,
        cursor: result.cursor ?? base.cursor,
        truncated: result.truncated,
        capped: appended.capped,
        loading: false,
        error: null
      };
    }
    render();
  };

  const loadView = (view: string) => {
    if (state.phase !== 'ready') return;
    if (view === 'files' && !state.files.loaded && !state.files.loading) void loadEntries('.', false);
    if (view === 'git' && !state.git.loaded && !state.git.loading) void loadGit(false);
    if (view === 'tasks' && !state.tasks.loaded && !state.tasks.loading) void loadTasks(false);
  };

  const actions: ExplorerActions = {
    selectView: (view) => {
      if (!config.views.includes(view)) return;
      state.view = view;
      render();
      loadView(view);
    },
    openDirectory: (path) => void loadEntries(path, false),
    openFile: (path) => void loadPreview(path, false),
    moreEntries: () => void loadEntries(state.files.path, true),
    morePreview: () => { if (state.preview) void loadPreview(state.preview.path, true); },
    refreshGit: () => void loadGit(false),
    toggleStaged: () => {
      state.git = { ...state.git, staged: !state.git.staged };
      void loadGit(false);
    },
    diffPath: (path) => {
      state.git = { ...state.git, path };
      void loadGit(false);
    },
    moreDiff: () => void loadGit(true),
    refreshTasks: () => void loadTasks(false),
    moreTasks: () => void loadTasks(true),
    selectTask: (id) => void loadTask(id, false),
    moreTaskOutput: () => { if (state.task) void loadTask(state.task.id, true); }
  };

  const applyHostContext = (context: unknown) => {
    const theme = context && typeof context === 'object' ? (context as Rec).theme : undefined;
    if (theme === 'light' || theme === 'dark') doc.documentElement.setAttribute('data-theme', theme);
  };

  /** The render tool's result decides which workspace the view reads; the server resolved and authorized it. */
  const applyShowResult = (params: unknown) => {
    const result = normalizeToolResult(params, limits.maxMessageChars);
    if (!result.ok) {
      const kind = classifyFailure(result.error.code);
      state.phase = kind;
      state.failure = result.error;
      render();
      return;
    }
    const data = (result.data ?? {}) as Rec;
    const workspace = (data.workspace && typeof data.workspace === 'object' ? data.workspace : {}) as Rec;
    if (typeof data.workspaceId !== 'string' || !/^ws_[A-Za-z0-9_-]{20,80}$/.test(data.workspaceId)) {
      state.phase = 'error';
      state.failure = { code: 'INTERNAL_ERROR', message: 'The result named no workspace.' };
      render();
      return;
    }
    state.workspaceId = data.workspaceId;
    state.workspace = {
      status: boundedText(workspace.status, 32),
      ref: boundedText(workspace.ref, 256),
      repositoryUrl: boundedText(workspace.repositoryUrl, 512),
      expiresAt: boundedText(workspace.expiresAt, 64),
      warnings: Array.isArray(workspace.leaseWarnings) ? (workspace.leaseWarnings as unknown[]).slice(0, 5).map((warning) => boundedText(warning, limits.maxMessageChars)) : []
    };
    if (typeof data.view === 'string' && config.views.includes(data.view)) state.view = data.view;
    state.phase = workspacePhase(workspace.status);
    state.failure = null;
    render();
    loadView(state.view);
  };

  win.addEventListener('message', (event) => {
    if (event.source !== win.parent) return;
    const message = event.data;
    if (!message || typeof message !== 'object' || (message as Rec).jsonrpc !== '2.0') return;
    const { id, method, params, result, error } = message as Rec;
    if (method === undefined) {
      if (typeof id !== 'number') return;
      const waiter = pending.get(id);
      if (!waiter) return;
      pending.delete(id);
      win.clearTimeout(waiter.timer);
      if (error && typeof error === 'object') waiter.reject(new Error(boundedText((error as Rec).message, limits.maxMessageChars) || 'The host refused the request.'));
      else waiter.resolve(result);
      return;
    }
    if (typeof method !== 'string') return;
    if (id !== undefined && id !== null) {
      if (method === 'ui/resource-teardown' || method === 'ping') post({ jsonrpc: '2.0', id, result: {} });
      else post({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
      return;
    }
    if (method === 'ui/notifications/tool-input') {
      const args = params && typeof params === 'object' ? (params as Rec).arguments : undefined;
      const view = args && typeof args === 'object' ? (args as Rec).view : undefined;
      if (typeof view === 'string' && config.views.includes(view) && state.phase === 'waiting') {
        state.view = view;
        render();
      }
    } else if (method === 'ui/notifications/tool-result') {
      applyShowResult(params);
    } else if (method === 'ui/notifications/tool-cancelled') {
      state.phase = 'error';
      state.failure = { code: 'CANCELLED', message: 'The host cancelled the request.' };
      render();
    } else if (method === 'ui/notifications/host-context-changed') {
      applyHostContext(params);
    }
  });

  render();
  request('ui/initialize', {
    protocolVersion: config.protocolVersion,
    appInfo: { name: 'cloud-harness-workspace-explorer', version: config.version },
    appCapabilities: { availableDisplayModes: ['inline'] }
  }).then((result) => {
    applyHostContext(result && typeof result === 'object' ? (result as Rec).hostContext : undefined);
    initialized = true;
    notify('ui/notifications/initialized');
    if (state.phase === 'connecting') state.phase = 'waiting';
    render();
  }, () => {
    state.phase = 'no-host';
    render();
  });
}

/** Serialized into the bundle in this order; each may call only the others. */
export const VIEW_FUNCTIONS: ReadonlyArray<(...args: never[]) => unknown> = [
  h, isSafeAttribute, isSafeTag, mountViewNode, boundedText, normalizeToolResult, classifyFailure, workspacePhase,
  joinPath, parentPath, sortEntries, parseGitStatus, classifyDiffLine, diffLines, appendBounded, readTasks, statusTone,
  initialExplorerState, renderNotice, renderPanelError, renderButton, renderPhaseNotice, renderHeader, renderTabs,
  renderFiles, renderGit, renderTasks, renderExplorer, startWorkspaceExplorer
];
