// End-to-end test of the permission prompts, plus clicking from a wide
// window's screenshot.

import assert from 'node:assert/strict';
import { launch, makePrompter, makeSteps, patchFile, serve } from './harness.js';

// A screen wide enough for a window whose screenshots get scaled down (the
// cap is 1600 px).
process.env.MOZ_HEADLESS_WIDTH = '2560';
process.env.MOZ_HEADLESS_HEIGHT = '1200';

const NAV_TIMEOUT_MS = 2000; // shortened in the test copy; 30 s in the real one
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const html = (res, body) => {
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.end(body);
};

const { step, finish } = makeSteps();

async function main() {
  const prompter = await makePrompter();

  let otherServed = false;
  const other = await serve((req, res) => {
    otherServed = true;
    html(res, '<title>Other site</title><p>OTHER SITE SECRET</p>');
  });

  let releaseRedirect = () => {};
  const shifty = await serve((req, res) => {
    if (req.url === '/hold') {
      releaseRedirect = () => res.end('go');
      return;
    }
    html(res, `<title>Shifty</title><p>shifty page</p>
      <script>fetch('/hold').then(() => { location.href = '${other.origin}/'; });</script>`);
  });

  const slow = await serve(async (req, res) => {
    await sleep(500);
    html(res, '<title>Slow page</title><p>slow</p>');
  });

  const home = await serve((req, res) =>
    html(res, `<title>Home</title><a href="${shifty.origin}/">To shifty</a>
      <button style="position:fixed; left:2300px; top:300px; width:120px; height:60px">Far right</button>`));

  const { call, waitForConnection, close } = await launch({
    alwaysAllowed: [home.origin],
    firefoxArgs: ['--width', '2560', '--height', '1200'],
    async patch(extDir) {
      await prompter.install(extDir);
      await patchFile(extDir, 'background/commands.js', 'NAV_TIMEOUT_MS = 30_000', `NAV_TIMEOUT_MS = ${NAV_TIMEOUT_MS}`);
    },
  });

  try {
    await step('extension connects to the MCP server', waitForConnection);

    let tabId;
    await step('an always-allowed site opens without a prompt', async () => {
      prompter.respond(async () => 'deny');
      ({ data: { id: tabId } } = await call('new_tab', { url: `${home.origin}/` }));
      assert.equal(prompter.prompts.length, 0);
    });

    await step('clicks land correctly from a scaled-down screenshot', async () => {
      const { text } = await call('screenshot', { tabId });
      const width = Number(text.match(/\((\d+)x\d+/)[1]);
      const { text: page } = await call('read_page', { tabId });
      const viewport = Number(page.match(/Viewport (\d+)x/)[1]);
      assert.equal(width, 1600);
      assert.ok(viewport > 2400, `window is only ${viewport} px wide`);
      const { data } = await call('click', { tabId, x: (2360 * width) / viewport, y: (330 * width) / viewport });
      assert.match(data.clicked, /"Far right"/);
    });

    await step('permission does not carry over if the tab changes site during the prompt', async () => {
      const { text } = await call('read_page', { tabId });
      const ref = text.match(/\[(e\d+)\] link "To shifty"/)[1];
      await call('click', { tabId, ref });
      prompter.respond(async () => {
        otherServed = false;
        releaseRedirect();
        while (!otherServed) await sleep(20);
        await sleep(500); // let the new page finish loading
        return 'session';
      });
      const result = await call('read_page', { tabId, mode: 'text' }).then((r) => r.text, (e) => e.message);
      assert.equal(prompter.prompts[0]?.origin, shifty.origin);
      assert.doesNotMatch(result, /OTHER SITE SECRET/);
      assert.match(result, /SITE_CHANGED/);
    });

    await step('denying a site blocks it', async () => {
      prompter.respond(async () => 'deny');
      await assert.rejects(call('screenshot', { tabId }), /DENIED/);
      assert.equal(prompter.prompts[0]?.origin, other.origin);
    });

    await step('navigate waits for the page even when approval is slow', async () => {
      prompter.respond(async () => {
        await sleep(NAV_TIMEOUT_MS + 500);
        return 'session';
      });
      const { data } = await call('navigate', { tabId, url: `${slow.origin}/` });
      assert.equal(prompter.prompts.length, 1);
      assert.equal(data.loaded, true);
      assert.equal(data.title, 'Slow page');
    });

    await step('tab tools ask once, and denying blocks all of them', async () => {
      prompter.respond(async () => 'deny');
      await assert.rejects(call('list_tabs'), /DENIED/);
      await assert.rejects(call('select_tab', { tabId }), /DENIED/);
      await assert.rejects(call('close_tab', { tabId }), /DENIED/);
      assert.deepEqual(prompter.prompts.map((p) => p.origin), ['tabs:']);
      const { text } = await call('read_page', { tabId, mode: 'text' });
      assert.match(text, /Slow page/, 'the tab should still be open');
    });
  } finally {
    await close();
    for (const s of [prompter, other, shifty, slow, home]) {
      s.server.closeAllConnections();
      s.server.close();
    }
  }
  finish();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
