#!/usr/bin/env node
// Entry point. Claude Code (or any MCP client) launches this over stdio.
// stdout carries the MCP protocol, so all logging goes to stderr.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { readFileSync } from 'node:fs';
import { Bridge } from './bridge.js';
import { loadOrCreateToken, tokenPath } from './token.js';
import { registerTools } from './tools.js';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const port = Number(process.env.FMB_PORT || 8765);
const log = (msg) => process.stderr.write(`[firefox-mcp-bridge] ${msg}\n`);

if (process.argv.includes('--print-token')) {
  const token = loadOrCreateToken();
  process.stdout.write(`${token}\n`);
  process.stderr.write(`(stored in ${tokenPath()}; paste it into the extension's settings)\n`);
  process.exit(0);
}

const bridge = new Bridge({ token: loadOrCreateToken, port, log });
try {
  await bridge.start();
} catch (err) {
  // Usually another session has the port. The first tool call will ask for
  // it, or explain the problem.
  log(`Not listening on port ${port} yet: ${err.message}`);
}
bridge.standBy();

const server = new McpServer({ name: 'firefox-mcp-bridge', version: pkg.version });
registerTools(server, bridge);
await server.connect(new StdioServerTransport());
log('MCP server ready');

const shutdown = async () => {
  await bridge.stop();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.stdin.on('close', shutdown);
