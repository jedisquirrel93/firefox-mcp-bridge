import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { TOOLS, registerTools, toContent } from '../src/tools.js';

/** A stand-in for Bridge that records calls. */
function fakeBridge(reply) {
  const calls = [];
  return {
    calls,
    call: async (method, params) => {
      calls.push({ method, params });
      return reply(method, params);
    },
  };
}

async function connectClient(bridge) {
  const server = new McpServer({ name: 'test', version: '0.0.0' });
  registerTools(server, bridge);
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await server.connect(serverT);
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  await client.connect(clientT);
  return client;
}

test('every tool is exposed over MCP with a description', async () => {
  const client = await connectClient(fakeBridge(() => 'ok'));
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), TOOLS.map((t) => t.name).sort());
  for (const t of tools) assert.ok(t.description.length > 10, t.name);
});

test('arguments are validated and defaults applied before reaching the extension', async () => {
  const bridge = fakeBridge(() => ({ text: 'page text' }));
  const client = await connectClient(bridge);
  const res = await client.callTool({ name: 'read_page', arguments: {} });
  assert.match(res.content[0].text, /<(untrusted-page-[0-9a-f]{24})>\npage text\n<\/\1>$/);
  assert.deepEqual(bridge.calls[0], {
    method: 'read_page',
    params: { mode: 'interactive', viewportOnly: false, maxChars: 20000 },
  });

  const bad = await client.callTool({ name: 'click', arguments: { ref: 'not-a-ref' } });
  assert.equal(bad.isError, true);
  assert.equal(bridge.calls.length, 1, 'invalid call must not reach the extension');
});

test('extension errors become MCP tool errors', async () => {
  const client = await connectClient({
    call: async () => {
      throw Object.assign(new Error('Not allowed on this site'), { code: 'DENIED' });
    },
  });
  const res = await client.callTool({ name: 'list_tabs', arguments: {} });
  assert.equal(res.isError, true);
  assert.equal(res.content[0].text, '[DENIED] Not allowed on this site');
});

test('screenshots become image content', () => {
  const content = toContent('screenshot', {
    dataUrl: 'data:image/jpeg;base64,QUJD',
    tabId: 3,
    width: 800,
    height: 600,
    scrollY: 0,
    title: 'Example',
    url: 'https://example.com/',
  });
  assert.deepEqual(content[0], { type: 'image', data: 'QUJD', mimeType: 'image/jpeg' });
  assert.match(content[1].text, /800x600/);
});
