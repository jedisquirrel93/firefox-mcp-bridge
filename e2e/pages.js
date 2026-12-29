// End-to-end test of awkward pages and situations: web components, icons,
// disabled and picky fields, scrolling panels, dialogs, failed loads, and tabs
// that are asleep or closed mid-action.

import assert from 'node:assert/strict';
import { appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import { launch, makeSteps, patchFile, serve } from './harness.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const { step, finish } = makeSteps();

// Pages report what happened to them by calling L().
const LOG = `<p id="log"></p><script>const L = (s) => { document.getElementById('log').textContent += s + ';'; };</script>`;

const PAGES = {
  '/': '<title>Home</title><h1 id="a">Home page</h1>',
  '/two': '<title>Two</title><p>page two</p>',
  '/svg': `<button onclick="L('icon clicked')" style="position:absolute; left:100px; top:100px; width:60px; height:60px; padding:0" aria-label="Star">
      <svg width="60" height="60"><rect width="60" height="60" fill="red"/></svg></button>
    <a href="/two" style="position:absolute; left:200px; top:100px"><svg width="60" height="60"><rect width="60" height="60"/></svg></a>`,
  '/components': `<x-panel><x-button>Slotted label</x-button></x-panel>
    <script>
      customElements.define('x-panel', class extends HTMLElement {
        constructor() {
          super();
          const root = this.attachShadow({ mode: 'open' });
          root.innerHTML = '<style>p { color: red }</style><button style="position:absolute; left:200px; top:200px; width:90px; height:40px">Inner</button>' +
            '<p>words in a component</p><p hidden>hidden words</p><input type="password" aria-label="Inner password" value="SECRET-E"><input aria-label="Inner field"><slot></slot>';
          root.querySelector('button').onclick = () => L('inner clicked');
        }
      });
      customElements.define('x-button', class extends HTMLElement {
        constructor() { super(); this.attachShadow({ mode: 'closed' }).innerHTML = '<button><slot></slot></button>'; }
      });
    </script>`,
  '/fields': `<fieldset disabled><button type="button" onclick="L('disabled clicked')">In fieldset</button></fieldset>
    <input aria-label="Fixed" readonly value="orig"><input aria-label="Off" disabled value="orig">
    <input aria-label="Number" type="number"><input aria-label="Date" type="date"><input aria-label="Tick" type="checkbox">
    <select aria-label="Pick" onchange="L('picked ' + this.selectedIndex)">
      <option value="x">One</option><option value="x">Two</option><option value="d" disabled>Three</option></select>`,
  '/keys': `<input aria-label="Keys" onkeydown="L([event.key, event.code, event.ctrlKey, event.shiftKey].join(' '))">
    <button onclick="L('pressed')" onfocus="L('focused')">Press me</button>`,
  '/forms': `<form onsubmit="event.preventDefault(); L('sent by ' + event.submitter?.name)"><input aria-label="Search"><button name="go">Go</button></form>
    <form onsubmit="event.preventDefault(); L('wrongly sent')"><input aria-label="First"><input aria-label="Second" required><button>Send</button></form>`,
  '/controls': `<label><input type="checkbox" onchange="L('ticked ' + this.checked)" style="position:absolute; opacity:0"> Fancy box</label>
    <label><input type="checkbox" onchange="L('second ' + this.checked)" style="display:none"> Second box</label>
    <div role="checkbox" aria-checked="true" tabindex="0">Aria box</div><button aria-expanded="false">Menu</button>
    <div contenteditable="plaintext-only" aria-label="Plain editor">x</div>`,
  '/panel': '<style>body { margin: 0; overflow: hidden }</style><div style="height:100vh; overflow:auto"><div style="height:5000px">tall</div></div>',
  '/dialog': `<button onclick="alert('hi')">Warn</button>`,
  '/closer': `<button onclick="window.close()">Close me</button>`,
  '/opener': `<a href="/two" target="_blank">Open another</a>`,
};

async function main() {
  const { server, origin } = await serve(async (req, res) => {
    const path = req.url.split('?')[0];
    if (path === '/empty') return res.writeHead(204).end();
    if (path === '/slow') await sleep(700);
    if (path === '/to-home') return res.writeHead(302, { location: '/' }).end();
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end((path === '/' ? '' : LOG) + (PAGES[path] ?? `<title>${path.slice(1)}</title>`));
  });
  const { port } = server.address();
  // A port nothing listens on any more, for a refused connection.
  const gone = await serve(() => {});
  await new Promise((r) => gone.server.close(r));

  const { call, waitForConnection, close } = await launch({
    alwaysAllowed: [origin, `http://localhost:${port}`, gone.origin, 'tabs:'],
    async patch(extDir) {
      // Stretch the moment in which the bridge can be switched off too soon.
      await patchFile(extDir, 'background/main.js', 'await browser.contentScripts.register(', `await (await new Promise((r) => setTimeout(r, 500)), browser).contentScripts.register(`);
      // Things no tool can do: select_tab with a negative id unloads that tab,
      // and with id 0 tests console capture (the next call gets the result).
      await appendFile(join(extDir, 'background/commands.js'), `
        const selectTab = commands.select_tab;
        const enable = (enabled) => browser.storage.local.set({ enabled });
        let captured = null;
        commands.select_tab = async ({ tabId }) => {
          if (tabId > 0) return selectTab({ tabId });
          if (tabId < 0) return browser.tabs.discard(-tabId).then(() => ({}));
          if (captured !== null) return { captured };
          await enable(false); await sleep(800);
          await enable(true); await sleep(250);
          await enable(false); await sleep(900);
          const tab = await browser.tabs.create({ url: '${origin}/two' });
          await sleep(400);
          [captured] = await browser.tabs.executeScript(tab.id, { code: 'Boolean(window.__fmbConsole)' });
          await enable(true);
        };`);
    },
  });

  const open = async (path) => (await call('new_tab', { url: origin + path })).data.id;
  const read = async (tabId, mode = 'both') => (await call('read_page', { tabId, mode })).text;
  const refIn = async (tabId, label) => {
    const page = await read(tabId, 'interactive');
    const ref = page.split('\n').find((l) => l.includes(`"${label}"`))?.match(/\[(e\d+)\]/)[1];
    assert.ok(ref, `"${label}" isn't listed in:\n${page}`);
    return ref;
  };
  /** Run a tool on the element with this label. */
  const on = async (tabId, tool, label, args = {}) => (await call(tool, { tabId, ref: await refIn(tabId, label), ...args })).data;

  try {
    await step('extension connects to the MCP server', waitForConnection);

    // -------------------------------------------------------------- loading

    await step('addresses work without a scheme', async () => {
      const { data } = await call('new_tab', { url: `localhost:${port}/two` });
      assert.equal(data.title, 'Two');
      const { data: again } = await call('navigate', { tabId: data.id, url: `127.0.0.1:${port}/` });
      assert.equal(again.title, 'Home');
    });

    await step('schemes other than http stay off-limits', async () => {
      for (const url of ['about:config', 'file:///etc/hosts', 'javascript:alert(1)', 'data:text/html,x']) {
        await assert.rejects(call('new_tab', { url }), /RESTRICTED/, url);
        await assert.rejects(call('navigate', { url }), /RESTRICTED/, url);
      }
    });

    await step('navigate reports the new page even if another was still loading', async () => {
      const tabId = await open('/');
      const first = call('navigate', { tabId, url: `${origin}/slow?1` });
      await sleep(200);
      const { data } = await call('navigate', { tabId, url: `${origin}/slow?2` });
      await first;
      assert.equal(data.url, `${origin}/slow?2`);
      assert.equal(data.loaded, true);
    });

    await step('new_tab waits for a slow page', async () => {
      const { data } = await call('new_tab', { url: `${origin}/slow` });
      assert.equal(data.title, 'slow');
      assert.equal(data.loaded, true);
    });

    await step('failed loads are not reported as loaded', async () => {
      const tabId = await open('/');
      const { data: empty } = await call('navigate', { tabId, url: `${origin}/empty` });
      assert.equal(empty.loaded, false);
      assert.match(empty.note, /stayed on the page/);
      const { data: refused } = await call('navigate', { tabId, url: `${gone.origin}/` });
      assert.equal(refused.loaded, false);
      assert.match(refused.note, /error page/);
      assert.equal((await call('new_tab', { url: `${gone.origin}/` })).data.loaded, false);
    });

    await step('redirects back to the same page and #links count as loaded', async () => {
      const tabId = await open('/');
      await sleep(400);
      for (const path of ['/to-home', '/#a', '/#a', '/']) {
        assert.equal((await call('navigate', { tabId, url: origin + path })).data.loaded, true, path);
      }
    });

    await step('going back or forward with no history fails quickly', async () => {
      const tabId = await open('/');
      const t = Date.now();
      await assert.rejects(call('navigate', { tabId, url: 'back' }), /NO_HISTORY/);
      await assert.rejects(call('navigate', { tabId, url: 'forward' }), /NO_HISTORY/);
      assert.ok(Date.now() - t < 8000);
    });

    // ----------------------------------------------------------------- tabs

    await step('unloaded tabs are loaded again when needed', async () => {
      const tabId = await open('/two');
      await open('/');
      await call('select_tab', { tabId: -tabId });
      assert.match(await read(tabId), /page two/);
    });

    await step('a click that closes its own tab succeeds', async () => {
      const opener = await open('/');
      const tabId = await open('/closer');
      assert.equal((await on(tabId, 'click', 'Close me')).tabClosed, true);
      await call('close_tab', { tabId: opener });
    });

    await step('a click that opens a tab says so', async () => {
      const { openedTabs } = await on(await open('/opener'), 'click', 'Open another');
      assert.equal(openedTabs.length, 1);
      assert.equal(openedTabs[0].title, 'Two');
    });

    await step('wait_for stops when its tab is closed', async () => {
      const tabId = await open('/');
      const t = Date.now();
      const waiting = assert.rejects(call('wait_for', { tabId, text: 'never', timeoutMs: 8000 }), /NO_TAB/);
      await sleep(300);
      await call('close_tab', { tabId });
      await waiting;
      assert.ok(Date.now() - t < 4000);
    });

    await step('a dialog does not hang the click that opened it', async () => {
      const t = Date.now();
      const { note } = await on(await open('/dialog'), 'click', 'Warn');
      assert.match(note, /dialog/);
      assert.ok(Date.now() - t < 8000);
    });

    // --------------------------------------------------------------- pages

    await step('icons can be clicked by position', async () => {
      const tabId = await open('/svg');
      const { data } = await call('click', { tabId, x: 130, y: 130 });
      assert.match(data.clicked, /button "Star"/);
      assert.match(await read(tabId), /icon clicked;/);
      assert.equal((await call('click', { tabId, x: 230, y: 130 })).data.title, 'Two');
    });

    await step('web components can be read and used', async () => {
      const tabId = await open('/components');
      const page = await read(tabId);
      assert.match(page, /words in a component/);
      assert.match(page, /button "Slotted label"/);
      assert.doesNotMatch(page, /hidden words|color: red|SECRET-/);
      await on(tabId, 'click', 'Inner');
      await call('click', { tabId, x: 240, y: 220 });
      assert.match(await read(tabId), /inner clicked;inner clicked;/);
      assert.match((await on(tabId, 'type', 'Inner field', { text: 'hi' })).typed, /value="hi"/);
      await assert.rejects(on(tabId, 'type', 'Inner password', { text: 'x' }), /SENSITIVE_FIELD/);
      assert.equal((await call('wait_for', { tabId, text: 'words in a component', timeoutMs: 1000 })).data.found, true);
    });

    await step('disabled, read-only and picky fields give errors', async () => {
      const tabId = await open('/fields');
      await assert.rejects(on(tabId, 'click', 'In fieldset'), /DISABLED/);
      await assert.rejects(on(tabId, 'type', 'Fixed', { text: 'new' }), /READ_ONLY/);
      await assert.rejects(on(tabId, 'type', 'Off', { text: 'new' }), /DISABLED/);
      await assert.rejects(on(tabId, 'type', 'Tick', { text: 'new' }), /NOT_EDITABLE/);
      await assert.rejects(on(tabId, 'type', 'Number', { text: 'abc' }), /INVALID_VALUE/);
      await assert.rejects(on(tabId, 'type', 'Date', { text: '01/02/2026' }), /YYYY-MM-DD/);
      assert.match((await on(tabId, 'type', 'Number', { text: '12.5' })).typed, /value="12.5"/);
      assert.match((await on(tabId, 'type', 'Date', { text: '2026-02-01' })).typed, /value="2026-02-01"/);
      assert.equal((await read(tabId)).match(/value="orig"/g).length, 2);
    });

    await step('select_option picks exactly the option asked for', async () => {
      const tabId = await open('/fields');
      await assert.rejects(on(tabId, 'select_option', 'Pick', { option: 'Three' }), /DISABLED/);
      await assert.rejects(on(tabId, 'select_option', 'Pick', { option: '' }), /NO_OPTION/);
      await on(tabId, 'select_option', 'Pick', { option: 'Two' });
      assert.match(await read(tabId), /picked 1;/);
    });

    await step('press_key sends shortcuts, digits and Space properly', async () => {
      const tabId = await open('/keys');
      await on(tabId, 'click', 'Keys');
      for (const key of ['1', 'Control+a', 'Shift+k', 'Control++']) await call('press_key', { tabId, key });
      assert.match(await read(tabId), /1 Digit1 false false;a KeyA true false;K KeyK false true;\+ Equal true false;/);
      await assert.rejects(call('press_key', { tabId, key: 'Banana+a' }), /BAD_KEY/);
      await call('press_key', { tabId, key: 'Tab' });
      await call('press_key', { tabId, key: 'Space' });
      assert.match(await read(tabId), /focused;pressed;/);
      assert.match((await call('press_key', { tabId, key: 'Shift+Tab' })).data.pressed, /"Keys"/);
    });

    await step('submitting uses the submit button, and says when a field is missing', async () => {
      const tabId = await open('/forms');
      await on(tabId, 'type', 'Search', { text: 'x', submit: true });
      assert.match(await read(tabId), /sent by go;/);
      assert.match((await on(tabId, 'type', 'First', { text: 'x', submit: true })).typed, /not submitted: .*"Second"/);
      assert.doesNotMatch(await read(tabId), /wrongly sent/);
    });

    await step('styled checkboxes, plain-text editors and control states are listed', async () => {
      const tabId = await open('/controls');
      await on(tabId, 'click', 'Fancy box');
      await on(tabId, 'click', 'Second box');
      const page = await read(tabId);
      assert.match(page, /ticked true;second true;/);
      assert.match(page, /checkbox "Fancy box" checked/);
      assert.match(page, /checkbox "Aria box" checked/);
      assert.match(page, /button "Menu" collapsed/);
      assert.match((await on(tabId, 'type', 'Plain editor', { text: 'new words' })).typed, /Plain editor/);
      assert.match(await read(tabId), /new words/);
    });

    await step('scroll moves the main panel when the page itself is fixed', async () => {
      const tabId = await open('/panel');
      const { data } = await call('scroll', { tabId, direction: 'down' });
      assert.ok(data.scrollY > 100, JSON.stringify(data));
      assert.equal(data.atBottom, false);
      assert.equal((await call('scroll', { tabId, direction: 'bottom' })).data.atBottom, true);
    });

    // Last, because it drops the connection.
    await step('console capture stays off if the bridge is switched off while connecting', async () => {
      await call('select_tab', { tabId: 0 }).catch(() => {});
      await sleep(3000);
      await waitForConnection();
      assert.equal((await call('select_tab', { tabId: 0 })).data.captured, false);
    });
  } finally {
    await close();
    server.closeAllConnections();
    server.close();
  }
  finish();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
