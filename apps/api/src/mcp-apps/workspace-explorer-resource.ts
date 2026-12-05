import { createHash } from 'node:crypto';
import type { ReadResourceResult, Resource } from '@modelcontextprotocol/server';
import {
  MCP_APP_MIME_TYPE,
  WORKSPACE_EXPLORER_ALLOWED_TOOLS,
  WORKSPACE_EXPLORER_LIMITS,
  WORKSPACE_EXPLORER_RESOURCE_URI,
  WORKSPACE_EXPLORER_VIEWS
} from '@cloud-harness/contracts';
import { serverVersion } from '../version.js';
import { VIEW_FUNCTIONS, type ViewConfig } from './workspace-explorer-view.js';

/** MCP Apps protocol version the view speaks in `ui/initialize`. */
export const MCP_APPS_PROTOCOL_VERSION = '2026-01-26';

/**
 * The view loads nothing from the network: every asset is inline and every read goes through the
 * host bridge. Empty allowlists keep the host's restrictive default CSP (no `connect-src`, no
 * remote scripts, styles, images, or frames).
 */
const RESOURCE_UI_META = {
  ui: {
    csp: { connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] },
    prefersBorder: true
  }
} as const;

const STYLES = `
:root { color-scheme: light dark; --bg: #ffffff; --fg: #1d1f23; --muted: #5d6470; --line: #d9dde3; --panel: #f6f7f9; --accent: #2457c5; --ok: #1b7f45; --bad: #b42318; --busy: #9a6700; --add: #e6f4ea; --del: #fdecea; --hunk: #eef2ff; }
@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) { --bg: #16181d; --fg: #e6e8eb; --muted: #9aa3ae; --line: #2e333b; --panel: #1e2128; --accent: #7aa2ff; --ok: #4ac27d; --bad: #ff7b72; --busy: #e3b341; --add: #12321f; --del: #3d1a1a; --hunk: #1d2540; } }
:root[data-theme="dark"] { --bg: #16181d; --fg: #e6e8eb; --muted: #9aa3ae; --line: #2e333b; --panel: #1e2128; --accent: #7aa2ff; --ok: #4ac27d; --bad: #ff7b72; --busy: #e3b341; --add: #12321f; --del: #3d1a1a; --hunk: #1d2540; }
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--fg); font: 14px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; }
.explorer { padding: 12px; max-width: 100%; }
h1 { font-size: 16px; margin: 0 0 4px; }
h2 { font-size: 14px; margin: 12px 0 6px; word-break: break-all; }
.meta { margin: 2px 0; color: var(--muted); display: flex; flex-wrap: wrap; gap: 8px; align-items: center; word-break: break-all; }
.warning { margin: 4px 0; color: var(--busy); }
nav[role="tablist"] { display: flex; gap: 4px; border-bottom: 1px solid var(--line); margin: 10px 0; overflow-x: auto; }
button { font: inherit; color: inherit; background: var(--panel); border: 1px solid var(--line); border-radius: 6px; padding: 6px 10px; cursor: pointer; min-height: 32px; }
button:hover { border-color: var(--accent); }
button:focus-visible, pre:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
button[role="tab"] { border: none; border-bottom: 2px solid transparent; border-radius: 0; background: transparent; }
button[role="tab"][aria-selected="true"] { border-bottom-color: var(--accent); font-weight: 600; }
button[aria-pressed="true"] { border-color: var(--accent); }
.toolbar { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; margin-bottom: 8px; word-break: break-all; }
ul { list-style: none; margin: 0; padding: 0; }
.tree li, .changes li, .tasks li, .graph li { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; padding: 2px 0; }
.entry { background: transparent; border-color: transparent; text-align: left; word-break: break-all; padding: 4px 6px; }
.entry-directory { font-weight: 600; }
.preview { margin-top: 12px; border-top: 1px solid var(--line); }
.code { background: var(--panel); border: 1px solid var(--line); border-radius: 6px; padding: 8px; overflow: auto; max-height: 480px; font: 12px/1.45 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; white-space: pre; tab-size: 4; }
.diff .line { display: block; }
.diff .add { background: var(--add); }
.diff .del { background: var(--del); }
.diff .hunk { background: var(--hunk); color: var(--accent); }
.diff .meta { color: var(--muted); }
.status-code { font-family: ui-monospace, monospace; white-space: pre; color: var(--muted); }
.badge { border: 1px solid currentColor; border-radius: 999px; padding: 0 8px; font-size: 12px; }
.muted, .tone-muted { color: var(--muted); }
.tone-ok { color: var(--ok); }
.tone-bad { color: var(--bad); }
.tone-busy { color: var(--busy); }
.notice { border: 1px solid var(--line); border-radius: 8px; padding: 12px; margin-top: 10px; background: var(--panel); }
.notice h2 { margin-top: 0; }
.panel-error { color: var(--bad); word-break: break-word; }
@media (max-width: 480px) { .explorer { padding: 8px; } .code { max-height: 320px; } }
@media (prefers-reduced-motion: reduce) { * { transition: none !important; } }
`;

/** JSON for an inline script: `<`, `>`, `&` and line separators are escaped so no value can close the element. */
function scriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026')
    .replaceAll(' ', '\\u2028')
    .replaceAll(' ', '\\u2029');
}

export function workspaceExplorerConfig(): ViewConfig {
  return {
    version: serverVersion,
    protocolVersion: MCP_APPS_PROTOCOL_VERSION,
    requestTimeoutMs: 60_000,
    allowedTools: [...WORKSPACE_EXPLORER_ALLOWED_TOOLS],
    views: [...WORKSPACE_EXPLORER_VIEWS],
    limits: { ...WORKSPACE_EXPLORER_LIMITS }
  };
}

/** The view script: the serialized view functions, then one call that starts the view. */
export function workspaceExplorerScript(config: ViewConfig = workspaceExplorerConfig()): string {
  const functions = VIEW_FUNCTIONS.map((fn) => fn.toString()).join('\n');
  const script = `"use strict";\n${functions}\nstartWorkspaceExplorer(window, ${scriptJson(config)});\n`;
  // The script is inlined into a <script> element, where any `</` could end it early.
  if (script.includes('</')) throw new Error('Workspace explorer script contains an element terminator');
  return script;
}

/**
 * The document's own Content Security Policy, a second layer under the host's: only the bundled
 * script (pinned by its hash) runs, inline styles apply, and nothing is fetched, framed, or posted.
 */
export function workspaceExplorerCsp(script: string): string {
  const hash = createHash('sha256').update(script, 'utf8').digest('base64');
  return `default-src 'none'; script-src 'sha256-${hash}'; style-src 'unsafe-inline'; connect-src 'none'; img-src 'none'; base-uri 'none'; form-action 'none'`;
}

let cachedHtml: string | undefined;

/** The self-contained HTML document the host renders; built once per process. */
export function workspaceExplorerHtml(): string {
  if (cachedHtml) return cachedHtml;
  const script = workspaceExplorerScript();
  cachedHtml = [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${workspaceExplorerCsp(script)}">`,
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<title>Cloud Harness workspace explorer</title>',
    `<style>${STYLES}</style>`,
    '</head>',
    '<body>',
    '<div id="app"></div>',
    `<script>${script}</script>`,
    '</body>',
    '</html>',
    ''
  ].join('\n');
  return cachedHtml;
}

export type AppResourceProvider = {
  list(): Resource[];
  read(uri: string): ReadResourceResult | undefined;
};

/** The MCP App resources the native server serves next to any other resources it has. */
export const appResources: AppResourceProvider = {
  list: () => [{
    uri: WORKSPACE_EXPLORER_RESOURCE_URI,
    name: 'workspace-explorer-v1',
    title: 'Workspace explorer',
    description: 'Read-only inline explorer for workspace files, Git changes, and managed tasks.',
    mimeType: MCP_APP_MIME_TYPE,
    _meta: RESOURCE_UI_META
  }],
  read: (uri) => uri === WORKSPACE_EXPLORER_RESOURCE_URI
    ? { contents: [{ uri: WORKSPACE_EXPLORER_RESOURCE_URI, mimeType: MCP_APP_MIME_TYPE, text: workspaceExplorerHtml(), _meta: RESOURCE_UI_META }] }
    : undefined
};
