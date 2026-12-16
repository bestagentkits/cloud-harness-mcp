import { main } from './mcp-tool-server.js';

// Started by a managed CLI as its only MCP server; see mcp-tool-server.ts.
main().catch(() => {
  process.exitCode = 1;
});
