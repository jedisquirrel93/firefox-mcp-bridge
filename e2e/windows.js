// End-to-end test of the per-window switch, using the real toolbar menu.

import assert from 'node:assert/strict';
import { appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import { launch, makePrompter, makeSteps, patchFile, serve } from './harness.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const html = (res, body) => {
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.end(body);
};
const outcome = (promise) => promise.then((r) => r.text, (e) => e.message);

async function until(check, what) {
  for (let i = 0; i < 100; i++) {
    if (await check()) return;
    await sleep(50);
  }
  throw new Error(`timed out waiting until ${what}`);
}

/**
 * Lets the test play the user. Adds code to the temporary extension copy that
 * fetches jobs from here: calls to Firefox's extension API, and clicks on the
 * checkboxes of the real menu page, opened in a background tab of a window.
 */
async function makeUser() {
  const queue = [];
  const waiting = new Map();
  let wake = () => {};
  let nextId = 1;
  const { server, origin } = await serve(async (req, res) => {
    if (req.method === 'POST') {
      let body = '';
      for await (const chunk of req) body += chunk;
      const { id, value, error } = JSON.parse(body);
      const { resolve, reject } = waiting.get(id);
      if (error) reject(new Error(error));
      else resolve(value);
      return res.end();
    }
    while (!queue.length) await new Promise((r) => (wake = r));
    res.end(JSON.stringify(queue.shift()));
  });
  const send = (job) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      waiting.set(id, { resolve, reject });
      queue.push({ id, ...job });
      wake();
    });
  return {
    server,
    api: (name, ...args) => send({ name, args }),
    /** Read a checkbox in a window's menu, or set it by clicking. */
    menu: (windowId, box, wanted) => send({ windowId, box, wanted }),
    async install(extDir) {
      await patchFile(extDir, 'manifest.json', "connect-src 'self'", `connect-src 'self' ${origin}`);
      await appendFile(join(extDir, 'background/main.js'), `
        const pause = (ms) => new Promise((r) => setTimeout(r, ms));
        async function useMenu({ windowId, box, wanted }) {
          const url = browser.runtime.getURL('popup/popup.html');
          const tab = await browser.tabs.create({ windowId, url, active: false });
          try {
            let doc;
            while (!doc || doc.getElementById('status-text').textContent === '…') {
              await pause(20);
              doc = browser.extension.getViews({ type: 'tab' }).find((v) => v.location.href === url && v.document.readyState === 'complete')?.document;
            }
            const el = doc.getElementById(box);
            if (wanted !== undefined && el.checked !== wanted) {
              el.click();
              await pause(100);
            }
            return el.checked;
          } finally {
            await browser.tabs.remove(tab.id);
          }
        }
        (async () => {
          for (;;) {
            const job = await (await fetch('${origin}/')).json();
            const reply = { id: job.id };
            try {
              if (job.box) reply.value = await useMenu(job);
              else {
                const [area, fn] = job.name.split('.');
                reply.value = (await browser[area][fn](...job.args)) ?? null;
              }
            } catch (e) {
              reply.error = String(e);
            }
            await fetch('${origin}/', { method: 'POST', body: JSON.stringify(reply) });
          }
        })();`);
    },
  };
}

const { step, finish } = makeSteps();

async function switching() {
  const prompter = await makePrompter();
  const user = await makeUser();
  let clicks = 0;
  const work = await serve((req, res) =>
    html(res, `<title>Work</title><p>WORK-BODY</p>
      <button onclick="window.open('/popup', '', 'width=300,height=300')">Pop up</button>`));
  const bank = await serve((req, res) => {
    if (req.url === '/clicked') clicks++;
    html(res, `<title>BANK-TITLE</title><p>BANK-BODY</p><button onclick="fetch('/clicked')">Pay</button><input aria-label="Name">`);
  });
  const asks = await serve((req, res) => html(res, '<title>Asks</title><p>ASKS-BODY</p>'));

  const { call, waitForConnection, close } = await launch({
    alwaysAllowed: [work.origin, bank.origin, 'tabs:'], // so that only the window switch can block these
    async patch(extDir) {
      await prompter.install(extDir);
      await user.install(extDir);
    },
  });

  const OFF = /WINDOW_OFF/;
  const badge = (windowId) => user.api('browserAction.getBadgeText', { windowId });
  const listed = async () => (await call('list_tabs')).data.tabs.map((t) => t.id);

  try {
    await step('extension connects to the MCP server', waitForConnection);

    let workTab, bankTab, workWin, bankWin, ref;
    await step('new windows start switched on', async () => {
      ({ data: { id: workTab, windowId: workWin } } = await call('new_tab', { url: `${work.origin}/` }));
      const win = await user.api('windows.create', { url: `${bank.origin}/` });
      bankWin = win.id;
      bankTab = win.tabs[0].id;
      await until(async () => /BANK-BODY/.test(await outcome(call('read_page', { tabId: bankTab, mode: 'text' }))), 'the bank page is readable');
      ref = (await call('read_page', { tabId: bankTab })).text.match(/\[(e\d+)\] button "Pay"/)[1];
      assert.equal(await user.menu(bankWin, 'window-on'), true);
      assert.equal(await badge(bankWin), 'ON');
    });

    await step('the menu switches off its own window only', async () => {
      await user.menu(bankWin, 'window-on', false);
      assert.equal(await user.menu(bankWin, 'window-on'), false);
      assert.equal(await user.menu(workWin, 'window-on'), true);
      assert.equal(await badge(bankWin), 'OFF');
      assert.equal(await badge(workWin), 'ON');
    });

    await step('every tool refuses a tab in that window', async () => {
      const t = { tabId: bankTab };
      const attempts = {
        select_tab: t,
        close_tab: t,
        navigate: { ...t, url: `${work.origin}/` },
        screenshot: t,
        read_page: t,
        click: { ...t, ref },
        type: { ...t, ref, text: 'x' },
        select_option: { ...t, ref, option: 'x' },
        press_key: { ...t, key: 'Enter' },
        scroll: { ...t, direction: 'down' },
        wait_for: { ...t, text: 'BANK-BODY' },
        console_logs: t,
        new_tab: { windowId: bankWin, url: `${work.origin}/` },
      };
      for (const [tool, args] of Object.entries(attempts)) {
        const result = await outcome(call(tool, args));
        assert.match(result, OFF, tool);
        assert.doesNotMatch(result, /BANK/, tool);
      }
      for (const url of ['back', 'forward', 'reload']) await assert.rejects(call('navigate', { ...t, url }), OFF, url);
      await assert.rejects(call('new_tab', { windowId: bankWin }), OFF);
      assert.equal(clicks, 0);
      const tab = await user.api('tabs.get', bankTab);
      assert.equal(tab.url, `${bank.origin}/`);
      assert.equal((await user.api('tabs.query', { windowId: bankWin })).length, 1);
    });

    await step('its tabs are left out of the tab list', async () => {
      const { text, data } = await call('list_tabs');
      assert.doesNotMatch(text, /BANK/);
      assert.ok(!data.tabs.some((t) => t.windowId === bankWin));
      assert.ok(data.tabs.some((t) => t.id === workTab));
      assert.match(data.note, /switched the bridge off/);
    });

    await step('with no tab given, a focused window that is off is refused, not swapped', async () => {
      await user.api('windows.update', bankWin, { focused: true });
      await until(async () => (await user.api('windows.getLastFocused')).id === bankWin, 'the bank window has the focus');
      await assert.rejects(call('read_page'), OFF);
      await assert.rejects(call('new_tab', { url: `${work.origin}/` }), OFF);
    });

    await step('other windows keep working, and can be given new tabs', async () => {
      const { text } = await call('read_page', { tabId: workTab, mode: 'text' });
      assert.match(text, /WORK-BODY/);
      const { data } = await call('new_tab', { url: `${work.origin}/`, windowId: workWin });
      assert.equal(data.windowId, workWin);
      await call('close_tab', { tabId: data.id });
    });

    await step('a tab follows the switch of the window it is moved to', async () => {
      const { data: { id } } = await call('new_tab', { url: `${work.origin}/`, windowId: workWin });
      await user.api('tabs.move', id, { windowId: bankWin, index: -1 });
      await assert.rejects(call('read_page', { tabId: id }), OFF);
      await user.api('tabs.move', id, { windowId: workWin, index: -1 });
      assert.match((await call('read_page', { tabId: id, mode: 'text' })).text, /WORK-BODY/);
      await call('close_tab', { tabId: id });
    });

    await step('a tab dragged out of a window that is off stays off', async () => {
      const extra = await user.api('tabs.create', { windowId: bankWin, url: `${bank.origin}/` });
      const { id } = await user.api('windows.create', { tabId: extra.id });
      await until(async () => (await badge(id)) === 'OFF', 'the new window is off');
      const tabs = await user.api('tabs.query', { windowId: id });
      assert.equal(tabs.length, 1);
      await assert.rejects(call('read_page', { tabId: tabs[0].id }), OFF);
      await user.api('windows.remove', id);
    });

    await step('switching off while a permission prompt is open wins over the answer', async () => {
      const { data: { id } } = await call('new_tab', { windowId: workWin });
      prompter.respond(async () => {
        await user.menu(workWin, 'window-on', false);
        return 'session';
      });
      await assert.rejects(call('navigate', { tabId: id, url: `${asks.origin}/` }), OFF);
      assert.equal(prompter.prompts.length, 1);
      assert.equal((await user.api('tabs.get', id)).url, 'about:blank');
      await user.menu(workWin, 'window-on', true);
      await call('close_tab', { tabId: id });
    });

    await step('switching off stops a wait that is under way', async () => {
      const waiting = outcome(call('wait_for', { tabId: workTab, text: 'never appears', timeoutMs: 20_000 }));
      await sleep(500);
      const t = Date.now();
      await user.menu(workWin, 'window-on', false);
      assert.match(await waiting, OFF);
      assert.ok(Date.now() - t < 8000, 'should stop well before its own timeout');
      await user.menu(workWin, 'window-on', true);
    });

    await step('switching back on restores access', async () => {
      await user.menu(bankWin, 'window-on', true);
      assert.equal(await badge(bankWin), 'ON');
      assert.match((await call('read_page', { tabId: bankTab, mode: 'text' })).text, /BANK-BODY/);
      assert.ok((await listed()).includes(bankTab));
    });

    await step('the "start switched off" setting affects only windows opened later', async () => {
      await user.menu(workWin, 'new-windows-off', true);
      assert.equal(await user.menu(workWin, 'window-on'), true);
      const win = await user.api('windows.create', { url: `${bank.origin}/` });
      await assert.rejects(call('read_page', { tabId: win.tabs[0].id }), OFF);
      assert.equal(await badge(win.id), 'OFF');
      await user.api('windows.remove', win.id);
    });

    await step('the main switch still turns everything off', async () => {
      await user.menu(workWin, 'enabled', false);
      await until(async () => (await badge(workWin)) === '', 'the badge is cleared');
      assert.equal(await badge(bankWin), '');
      await user.menu(workWin, 'enabled', true);
      await until(async () => (await badge(workWin)) === 'ON', 'the bridge is connected again');
    });
  } finally {
    await close();
    for (const s of [prompter, user, work, bank, asks]) {
      s.server.closeAllConnections();
      s.server.close();
    }
  }
}

async function strictStart() {
  const user = await makeUser();
  const { call, waitForConnection, close } = await launch({
    alwaysAllowed: ['tabs:'],
    settings: { newWindowsOff: true },
    patch: user.install,
  });
  try {
    await step('with that setting, everything is off after Firefox starts', async () => {
      await waitForConnection();
      const { data } = await call('list_tabs');
      assert.deepEqual(data.tabs, []);
      await assert.rejects(call('new_tab'), /WINDOW_OFF/);
    });
    await step('until the user switches a window on', async () => {
      const [win] = await user.api('windows.getAll');
      await user.menu(win.id, 'window-on', true);
      const { data } = await call('new_tab');
      assert.equal(data.windowId, win.id);
    });
  } finally {
    await close();
    user.server.closeAllConnections();
    user.server.close();
  }
}

async function main() {
  await switching();
  await strictStart();
  finish();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
