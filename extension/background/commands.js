// Command handlers. Each takes the params sent by the MCP server and
// returns a JSON-serialisable result (or throws).

import { ensureAllowed, PermissionError } from './sites.js';

const NAV_TIMEOUT_MS = 30_000;
const MAX_SCREENSHOT_WIDTH = 1600;

class CommandError extends Error {
  constructor(message, code = 'COMMAND_FAILED') {
    super(message);
    this.code = code;
  }
}

// ---------------------------------------------------------------- helpers

async function resolveTab(tabId) {
  if (tabId != null) {
    try {
      return await browser.tabs.get(tabId);
    } catch {
      throw new CommandError(`No tab with id ${tabId}. Use list_tabs to see open tabs.`, 'NO_TAB');
    }
  }
  const [tab] = await browser.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab) throw new CommandError('No active tab found.', 'NO_TAB');
  return tab;
}

/** Resolve the tab and check the user allows acting on its site. */
async function allowedTab(tabId, action) {
  const tab = await resolveTab(tabId);
  await ensureAllowed(tab.url, action);
  return tab;
}

function summariseTab(t) {
  return { id: t.id, windowId: t.windowId, active: t.active, title: t.title, url: t.url, status: t.status };
}

/** Inject the page agent (idempotent) and run one of its operations. */
async function runAgent(tabId, op, args = {}) {
  try {
    await browser.tabs.executeScript(tabId, { file: '/content/agent.js', runAt: 'document_idle' });
    const code = `window.__fmbAgent.run(${JSON.stringify(op)}, ${JSON.stringify(args)})`;
    const [result] = await browser.tabs.executeScript(tabId, { code });
    if (result && result.__error) throw new CommandError(result.__error, result.code || 'PAGE_ERROR');
    return result;
  } catch (err) {
    if (err instanceof CommandError) throw err;
    throw new CommandError(`Couldn't run in the page: ${err.message}`, 'INJECTION_FAILED');
  }
}

/** Resolve when the tab finishes loading (or after a timeout). */
function waitForLoad(tabId, timeoutMs = NAV_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const done = (timedOut) => {
      clearTimeout(timer);
      browser.tabs.onUpdated.removeListener(listener);
      resolve(!timedOut);
    };
    const listener = (id, change) => {
      if (id === tabId && change.status === 'complete') done(false);
    };
    const timer = setTimeout(() => done(true), timeoutMs);
    browser.tabs.onUpdated.addListener(listener, { tabId, properties: ['status'] });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** After a click or keypress, wait for any navigation it triggered. */
async function settleAfterAction(tabId, urlBefore) {
  await sleep(300);
  const tab = await browser.tabs.get(tabId);
  if (tab.status === 'loading') await waitForLoad(tabId, 10_000);
  const after = await browser.tabs.get(tabId);
  return { navigated: after.url !== urlBefore, url: after.url, title: after.title };
}

async function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

// --------------------------------------------------------------- commands

export const commands = {
  async list_tabs() {
    const tabs = await browser.tabs.query({});
    return { tabs: tabs.map(summariseTab) };
  },

  async new_tab({ url }) {
    if (url) await ensureAllowed(url, `open ${url}`);
    const tab = await browser.tabs.create({ url: url || 'about:blank', active: true });
    if (url) await waitForLoad(tab.id);
    return summariseTab(await browser.tabs.get(tab.id));
  },

  async select_tab({ tabId }) {
    const tab = await resolveTab(tabId);
    await browser.tabs.update(tab.id, { active: true });
    await browser.windows.update(tab.windowId, { focused: true });
    return summariseTab(await browser.tabs.get(tab.id));
  },

  async close_tab({ tabId }) {
    const tab = await resolveTab(tabId);
    await browser.tabs.remove(tab.id);
    return { closed: tab.id };
  },

  async navigate({ url, tabId }) {
    const tab = await resolveTab(tabId);
    const loaded = waitForLoad(tab.id);
    if (url === 'back' || url === 'forward' || url === 'reload') {
      await ensureAllowed(tab.url, `${url} on this page`);
      if (url === 'back') await browser.tabs.goBack(tab.id);
      else if (url === 'forward') await browser.tabs.goForward(tab.id);
      else await browser.tabs.reload(tab.id);
    } else {
      if (!/^[a-z][a-z0-9+.-]*:/i.test(url)) url = `https://${url}`;
      await ensureAllowed(url, `open ${url}`);
      await browser.tabs.update(tab.id, { url });
    }
    const finished = await loaded;
    const after = await browser.tabs.get(tab.id);
    return { ...summariseTab(after), loaded: finished };
  },

  async screenshot({ tabId }) {
    const tab = await allowedTab(tabId, 'take a screenshot');
    if (!tab.active) {
      await browser.tabs.update(tab.id, { active: true });
      await sleep(150); // let it paint
    }
    // Ask the page for its viewport so the image can be scaled to CSS
    // pixels, making screenshot coordinates usable for click(x, y).
    let info = null;
    try {
      info = await runAgent(tab.id, 'pageInfo');
    } catch {
      /* some pages can't be scripted; send the raw capture */
    }
    const raw = await browser.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
    const bitmap = await createImageBitmap(await (await fetch(raw)).blob());
    let width = info?.viewportWidth || bitmap.width;
    let height = info?.viewportHeight || bitmap.height;
    if (width > MAX_SCREENSHOT_WIDTH) {
      height = Math.round((height * MAX_SCREENSHOT_WIDTH) / width);
      width = MAX_SCREENSHOT_WIDTH;
    }
    const canvas = new OffscreenCanvas(width, height);
    canvas.getContext('2d').drawImage(bitmap, 0, 0, width, height);
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.8 });
    return {
      dataUrl: await blobToDataUrl(blob),
      width,
      height,
      tabId: tab.id,
      title: tab.title,
      url: tab.url,
      scrollY: info?.scrollY ?? 0,
    };
  },

  async read_page({ tabId, ...args }) {
    const tab = await allowedTab(tabId, 'read this page');
    return { text: await runAgent(tab.id, 'readPage', args) };
  },

  async click({ tabId, ref, x, y }) {
    if (!ref && (x == null || y == null)) throw new CommandError('Give either ref or both x and y.', 'BAD_ARGS');
    const tab = await allowedTab(tabId, 'click on this page');
    const clicked = await runAgent(tab.id, 'click', { ref, x, y });
    return { clicked, ...(await settleAfterAction(tab.id, tab.url)) };
  },

  async type({ tabId, ...args }) {
    const tab = await allowedTab(tabId, 'type on this page');
    const typed = await runAgent(tab.id, 'type', args);
    return { typed, ...(args.submit ? await settleAfterAction(tab.id, tab.url) : {}) };
  },

  async select_option({ tabId, ...args }) {
    const tab = await allowedTab(tabId, 'choose options on this page');
    return { selected: await runAgent(tab.id, 'selectOption', args) };
  },

  async press_key({ tabId, key }) {
    const tab = await allowedTab(tabId, 'press keys on this page');
    const pressed = await runAgent(tab.id, 'pressKey', { key });
    return { pressed, ...(await settleAfterAction(tab.id, tab.url)) };
  },

  async scroll({ tabId, ...args }) {
    const tab = await allowedTab(tabId, 'scroll this page');
    return await runAgent(tab.id, 'scroll', args);
  },

  async wait_for({ tabId, text, ms, timeoutMs = 10_000 }) {
    if (ms != null && !text) {
      await sleep(ms);
      return { waited: ms };
    }
    if (!text) throw new CommandError('Give text to wait for, or ms.', 'BAD_ARGS');
    const tab = await allowedTab(tabId, 'read this page');
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      try {
        if (await runAgent(tab.id, 'hasText', { text })) return { found: true, afterMs: Date.now() - start };
      } catch {
        /* page may be mid-navigation; keep polling */
      }
      await sleep(250);
    }
    return { found: false, afterMs: Date.now() - start };
  },

  async console_logs({ tabId, level, clear }) {
    const tab = await allowedTab(tabId, 'read console messages');
    return await runAgent(tab.id, 'consoleLogs', { level, clear });
  },
};

export async function dispatch(method, params) {
  const handler = Object.hasOwn(commands, method) ? commands[method] : null;
  if (!handler) throw new CommandError(`Unknown command "${method}"`, 'UNKNOWN_COMMAND');
  return handler(params ?? {});
}

export { CommandError, PermissionError };
