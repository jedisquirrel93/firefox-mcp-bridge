// End-to-end test: real MCP server + real extension + real (headless) Firefox.
//
//   npm run test:e2e
//
// 1. Serves e2e/fixture.html from a local HTTP server.
// 2. Copies the extension to a temp folder with a config.json holding a
//    random token, a free port, and the fixture's origin pre-allowed.
// 3. Launches the MCP server (server/src/index.js) over stdio, exactly as
//    Claude Code would.
// 4. Starts headless Firefox with a throwaway profile via web-ext.
// 5. Drives the fixture through MCP tool calls and checks the results.

import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import webExt from 'web-ext';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const firefoxBinary = process.env.FIREFOX_BIN || 'firefox';
const headless = process.env.HEADFUL !== '1';

function freePort() {
  return new Promise((resolve) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

async function serveFixture() {
  const fixture = await readFile(join(root, 'e2e/fixture.html'));
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    if (req.url === '/page2.html') return res.end('<title>Page two</title><h1>Welcome to page two</h1>');
    res.end(fixture);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, origin: `http://127.0.0.1:${server.address().port}` };
}

const results = [];
async function step(name, fn) {
  const t = Date.now();
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  ✔ ${name} (${Date.now() - t} ms)`);
  } catch (err) {
    results.push({ name, ok: false });
    console.log(`  ✖ ${name}\n      ${err.stack?.split('\n').slice(0, 3).join('\n      ')}`);
  }
}

async function main() {
  const token = randomBytes(32).toString('hex');
  const port = await freePort();
  const { server: http, origin } = await serveFixture();

  const extDir = await mkdtemp(join(tmpdir(), 'fmb-ext-'));
  await cp(join(root, 'extension'), extDir, { recursive: true });
  await writeFile(join(extDir, 'config.json'), JSON.stringify({ token, port, enabled: true, alwaysAllowed: [origin] }));

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(root, 'server/src/index.js')],
    env: { ...process.env, FMB_TOKEN: token, FMB_PORT: String(port) },
    stderr: 'pipe',
  });
  const serverLog = [];
  transport.stderr?.on('data', (d) => serverLog.push(d.toString()));
  const client = new Client({ name: 'e2e', version: '0.0.0' });
  await client.connect(transport);

  console.log(`Launching ${headless ? 'headless ' : ''}Firefox…`);
  const runner = await webExt.cmd.run(
    {
      sourceDir: extDir,
      firefox: firefoxBinary,
      args: headless ? ['--headless'] : [],
      noInput: true,
      noReload: true,
      startUrl: ['about:blank'],
    },
    { shouldExitProgram: false },
  );

  const call = async (name, args = {}) => {
    const res = await client.callTool({ name, arguments: args });
    const text = res.content.find((c) => c.type === 'text')?.text ?? '';
    if (res.isError) throw Object.assign(new Error(text), { toolError: true });
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
    return { res, text, data: parsed };
  };

  const refFor = (pageText, pattern) => {
    const line = pageText.split('\n').find((l) => pattern.test(l));
    assert.ok(line, `no element matching ${pattern} in:\n${pageText}`);
    return line.match(/\[(e\d+)\]/)[1];
  };

  try {
    // The extension connects on its own once Firefox has started.
    await step('extension connects to the MCP server', async () => {
      const deadline = Date.now() + 30_000;
      for (;;) {
        try {
          await call('list_tabs');
          return;
        } catch (err) {
          if (Date.now() > deadline) throw new Error(`never connected:\n${serverLog.join('')}\n${err.message}`);
          await new Promise((r) => setTimeout(r, 500));
        }
      }
    });

    let page;
    await step('navigate loads the fixture', async () => {
      const { data } = await call('navigate', { url: `${origin}/` });
      assert.equal(data.title, 'Bridge test fixture');
      assert.equal(data.loaded, true);
    });

    await step('read_page lists interactive elements with refs', async () => {
      ({ text: page } = await call('read_page', {}));
      assert.match(page, /textbox\(text\) "Full name"/);
      assert.match(page, /button "Sign up"/);
      assert.match(page, /link "Go to page two" → \/page2\.html/);
      assert.match(page, /select "Colour" options=\[\*Red \| Green \| Blue\]/);
    });

    await step('read_page query filters elements', async () => {
      const { text } = await call('read_page', { query: 'colour' });
      assert.match(text, /Interactive elements \(1\)/);
    });

    await step('read_page text mode returns page text', async () => {
      const { text } = await call('read_page', { mode: 'text' });
      assert.match(text, /Bottom of page/);
    });

    await step('type fills a text field', async () => {
      await call('type', { ref: refFor(page, /"Full name"/), text: 'Ada Lovelace' });
      const { text } = await call('read_page', { query: 'full name' });
      assert.match(text, /value="Ada Lovelace"/);
    });

    await step('type refuses password fields', async () => {
      await assert.rejects(call('type', { ref: refFor(page, /"Password"/), text: 'hunter2' }), /SENSITIVE_FIELD/);
    });

    await step('select_option picks by visible text', async () => {
      const { data } = await call('select_option', { ref: refFor(page, /"Colour"/), option: 'blue' });
      assert.match(data.selected, /→ Blue/);
    });

    await step('click submits the form', async () => {
      await call('click', { ref: refFor(page, /button "Sign up"/) });
      const { data } = await call('wait_for', { text: 'Submitted: Ada Lovelace / Blue', timeoutMs: 3000 });
      assert.equal(data.found, true);
    });

    await step('wait_for sees content that appears later', async () => {
      await call('click', { ref: refFor(page, /button "Load more"/) });
      const { data } = await call('wait_for', { text: 'More content loaded', timeoutMs: 5000 });
      assert.equal(data.found, true);
      assert.ok(data.afterMs >= 200, `appeared suspiciously fast (${data.afterMs} ms)`);
    });

    await step('type works in contenteditable elements', async () => {
      await call('type', { ref: refFor(page, /editable "Notes"/), text: 'remember the milk' });
      const { data } = await call('wait_for', { text: 'remember the milk', timeoutMs: 1000 });
      assert.equal(data.found, true);
    });

    await step('console_logs captures logs, warnings and uncaught errors', async () => {
      const { data } = await call('console_logs', {});
      const messages = data.entries.map((e) => `${e.level}: ${e.message}`).join('\n');
      assert.match(messages, /log: hello from fixture \{"n":1\}/);
      assert.match(messages, /warn: button clicked/);
      assert.match(messages, /error: Uncaught Error: deliberate test error/);
      const errorsOnly = await call('console_logs', { level: 'error' });
      assert.ok(errorsOnly.data.entries.every((e) => e.level === 'error'));
    });

    await step('scroll reaches the bottom', async () => {
      const { data } = await call('scroll', { direction: 'bottom' });
      assert.equal(data.atBottom, true);
      assert.ok(data.scrollY > 1000);
    });

    await step('screenshot returns a scaled JPEG', async () => {
      const { res } = await call('screenshot', {});
      const img = res.content.find((c) => c.type === 'image');
      assert.equal(img.mimeType, 'image/jpeg');
      assert.ok(Buffer.from(img.data, 'base64').length > 1000);
      await writeFile(join(tmpdir(), 'fmb-e2e-screenshot.jpg'), Buffer.from(img.data, 'base64'));
    });

    await step('click by coordinates hits the element at that point', async () => {
      await call('scroll', { direction: 'top' });
      const { data } = await call('click', { x: 40, y: 30 }); // the <h1>
      assert.match(data.clicked, /h1|Fixture/);
    });

    await step('press_key Tab moves focus', async () => {
      await call('click', { ref: refFor(page, /"Full name"/) });
      const { data } = await call('press_key', { key: 'Tab' });
      assert.match(data.pressed, /Tab → .*"Password"/);
    });

    await step('clicking a link follows it', async () => {
      const { data } = await call('click', { ref: refFor(page, /link "Go to page two"/) });
      assert.equal(data.navigated, true);
      assert.equal(data.title, 'Page two');
    });

    await step('stale refs give a helpful error', async () => {
      await assert.rejects(call('click', { ref: refFor(page, /button "Sign up"/) }), /STALE_REF|no longer on the page/);
    });

    await step('navigate back returns to the fixture', async () => {
      const { data } = await call('navigate', { url: 'back' });
      assert.equal(data.title, 'Bridge test fixture');
    });

    await step('internal pages are refused', async () => {
      await assert.rejects(call('navigate', { url: 'about:config' }), /RESTRICTED/);
    });

    await step('new_tab, select_tab and close_tab manage tabs', async () => {
      const { data: tab } = await call('new_tab', { url: `${origin}/page2.html` });
      assert.equal(tab.title, 'Page two');
      const { data: list } = await call('list_tabs');
      assert.ok(list.tabs.some((t) => t.id === tab.id && t.active));
      await call('close_tab', { tabId: tab.id });
      const { data: after } = await call('list_tabs');
      assert.ok(!after.tabs.some((t) => t.id === tab.id));
    });
  } finally {
    await runner.exit();
    await client.close();
    http.close();
    await rm(extDir, { recursive: true, force: true });
  }

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  if (failed && process.env.DEBUG) console.log(serverLog.join(''));
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
