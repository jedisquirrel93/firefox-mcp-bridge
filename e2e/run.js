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
import { readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launch, makeSteps, root, serve } from './harness.js';

const { step, finish } = makeSteps();

async function main() {
  const fixture = await readFile(join(root, 'e2e/fixture.html'));
  const { server: http, origin } = await serve((req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    if (req.url === '/page2.html') return res.end('<title>Page two</title><h1>Welcome to page two</h1>');
    res.end(fixture);
  });
  const { call, waitForConnection, close } = await launch({ alwaysAllowed: [origin, 'tabs:'] });

  const refFor = (pageText, pattern) => {
    const line = pageText.split('\n').find((l) => pattern.test(l));
    assert.ok(line, `no element matching ${pattern} in:\n${pageText}`);
    return line.match(/\[(e\d+)\]/)[1];
  };

  try {
    await step('extension connects to the MCP server', waitForConnection);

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
    await close();
    http.close();
  }
  finish();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
