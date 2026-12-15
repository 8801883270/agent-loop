// Entry point for running the capture-ops MCP server over stdio,
// e.g. from Claude Code via .mcp.json, or from the loop runner.
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createCaptureOpsServer } from './server.js';

await createCaptureOpsServer().connect(new StdioServerTransport());
