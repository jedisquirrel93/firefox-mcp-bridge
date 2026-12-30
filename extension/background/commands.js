// Command handlers. Each takes the params sent by the MCP server and
// returns a JSON-serialisable result (or throws).

import { assertSession, currentSession } from './session.js';
import { ensureAllowed, ensureTabsAllowed, isBlank, mayDescribe, originOf, PermissionError, restricted } from './sites.js';
import { assertWindowOn, windowIsOn } from './windows.js';

const NAV_TIMEOUT_MS = 30_000;
const MAX_SCREENSHOT_WIDTH = 1600;
// A tab counts as loaded once it has been quiet for this long. Firefox reports
// "complete" for a load that was interrupted, just before the next one starts.
const QUIET_MS = 100;
const HISTORY_START_MS = 2000; // going back or forward starts well within this
const ACTION_REPLY_MS = 3000; // actions answer at once unless a dialog is open

class CommandError extends Error {
  constructor(message, code = 'COMMAND_FAILED') {
    super(message);
    this.code = code;
  }
}

// ---------------------------------------------------------------- helpers

/**
 * Find a tab, and check that its window is switched on. Tabs can move between
 * windows and the user can flip the switch at any time, so call this again
 * after waiting for anything, just before acting on the tab.
 */
async function resolveTab(tabId) {
  let tab;
  if (tabId != null) {
    try {
      tab = await browser.tabs.get(tabId);
    } catch {
      throw new CommandError(`No tab with id ${tabId}. Use list_tabs to see open tabs.`, 'NO_TAB');
    }
  } else {
    [tab] = await browser.tabs.query({ active: true, lastFocusedWindow: true });
    if (!tab) throw new CommandError('No active tab found.', 'NO_TAB');
  }
  assertWindowOn(tab.windowId);
  return tab;
}

/** The window to open a new tab in: the one asked for, or the focused one. */
async function resolveWindow(windowId) {
  if (windowId != null) {
    const win = await browser.windows.get(windowId).catch(() => null);
    if (win?.type !== 'normal') throw new CommandError(`No window with id ${windowId} that can hold new tabs. Use list_tabs to see windows.`, 'NO_WINDOW');
    return win.id;
  }
  const focused = await browser.windows.getLastFocused().catch(() => null);
  if (focused?.type === 'normal') return focused.id;
  // A pop-up has the focus, and those can't hold more tabs.
  const tabs = await browser.tabs.query({ active: true, windowType: 'normal' });
  if (!tabs.length) throw new CommandError('No open window can hold a new tab.', 'NO_WINDOW');
  return tabs.reduce((a, b) => (b.lastAccessed > a.lastAccessed ? b : a)).windowId;
}

function siteChanged() {
  return new CommandError('The tab moved to a different site before the action could run, so nothing was done. Try again.', 'SITE_CHANGED');
}

/**
 * Resolve the tab and check the user allows acting on its site. A prompt can
 * stay open for a minute, so make sure the tab is still on the site the user
 * was asked about. runAgent checks once more inside the page.
 */
async function allowedTab(tabId, action) {
  const session = currentSession();
  const tab = await resolveTab(tabId);
  if (!originOf(tab.url)) throw restricted(); // includes the start page, which shows history
  await ensureAllowed(tab.url, action);
  let now = await resolveTab(tab.id);
  if (now.discarded) {
    // Firefox unloads idle tabs, and restores them unloaded after a restart.
    assertSession(session);
    const loaded = waitForLoad(tab.id);
    await browser.tabs.reload(tab.id);
    await loaded;
    now = await resolveTab(tab.id);
  }
  if (originOf(now.url) !== originOf(tab.url)) throw siteChanged();
  return { ...now, session };
}

/**
 * Title and address of a tab. A link or redirect can lead to a site the user
 * hasn't allowed, and addresses can hold secrets such as sign-in codes, so in
 * that case only the site is given.
 */
async function titleAndUrl(t) {
  if (await mayDescribe(t.url)) return { title: t.title, url: t.url };
  return { title: '(hidden until this site is allowed)', url: originOf(t.url) ?? '(internal page)' };
}

async function summariseTab(t) {
  return { id: t.id, windowId: t.windowId, active: t.active, ...(await titleAndUrl(t)), status: t.status };
}

/**
 * Inject the page agent (idempotent) and run one of its operations.
 * @param {browser.tabs.Tab} tab  From allowedTab. The operation only runs if
 *   the page is still on this tab's site: the tab may navigate at any await,
 *   so the check has to happen in the page, in the same script as the action.
 * @param {number | null} replyMs  Throw NO_REPLY if the page takes longer.
 */
async function runAgent(tab, op, args = {}, replyMs = null) {
  try {
    await browser.tabs.executeScript(tab.id, { file: '/content/agent.js', runAt: 'document_idle' });
    const code = `location.origin === ${JSON.stringify(originOf(tab.url))}
      ? window.__fmbAgent.run(${JSON.stringify(op)}, ${JSON.stringify(args)})
      : { __siteChanged: true }`;
    await resolveTab(tab.id); // the window may have been switched off meanwhile
    assertSession(tab.session);
    const running = browser.tabs.executeScript(tab.id, { code });
    const [result] = await (replyMs ? withTimeout(running, replyMs) : running);
    if (result && result.__siteChanged) throw siteChanged();
    if (result && result.__error) throw new CommandError(result.__error, result.code || 'PAGE_ERROR');
    return result;
  } catch (err) {
    if (err instanceof CommandError || err.code === 'CANCELLED' || err.code === 'WINDOW_OFF') throw err;
    throw new CommandError(`Couldn't run in the page: ${err.message}`, 'INJECTION_FAILED');
  }
}

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new CommandError('The page did not reply.', 'NO_REPLY')), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Run an agent operation that the page may answer with alert() or confirm(),
 * which blocks the script until the user closes the dialog.
 * @returns {Promise<{ value?: string, note?: string }>}
 */
async function act(tab, op, args) {
  try {
    return { value: await runAgent(tab, op, args, ACTION_REPLY_MS) };
  } catch (err) {
    if (err.code !== 'NO_REPLY') throw err;
    return {
      note: 'The page stopped responding during this action, most likely because it opened a dialog that the user has to answer in Firefox. The action probably went through, so check the page before repeating it.',
    };
  }
}

/**
 * Resolve once the tab has finished loading: true, or false after a timeout.
 * Call it before starting the load, or pass `started` if it's under way.
 * @param {{ timeoutMs?: number, startMs?: number, started?: boolean }} [opts]
 *   `startMs`: give up early if nothing at all happens within this time.
 */
function waitForLoad(tabId, { timeoutMs = NAV_TIMEOUT_MS, startMs, started = false } = {}) {
  return new Promise((resolve) => {
    let quiet = null;
    const done = (loaded) => {
      clearTimeout(timer);
      clearTimeout(startTimer);
      clearTimeout(quiet);
      browser.tabs.onUpdated.removeListener(onUpdated);
      browser.tabs.onRemoved.removeListener(onRemoved);
      resolve(loaded);
    };
    const check = async () => {
      const tab = await browser.tabs.get(tabId).catch(() => null);
      if (!tab) done(false);
      else if (tab.status === 'complete') done(true);
    };
    const onUpdated = () => {
      clearTimeout(startTimer);
      clearTimeout(quiet);
      quiet = setTimeout(check, QUIET_MS);
    };
    const onRemoved = (id) => {
      if (id === tabId) done(false);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    const startTimer = startMs ? setTimeout(() => done(false), startMs) : null;
    browser.tabs.onUpdated.addListener(onUpdated, { tabId, properties: ['status', 'url'] });
    browser.tabs.onRemoved.addListener(onRemoved);
    if (started) onUpdated();
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const withoutHash = (url) => url.split('#')[0];

/**
 * Why a finished load didn't bring up the page asked for, or null if it did.
 * @param {string} requested  The address asked for.
 * @param {string | null} before  The address the tab was on, if any.
 * @param {number} since  When the load was started.
 */
async function loadProblem(tabId, requested, before, since) {
  for (let i = 0; i < 10; i++) {
    if (i) await sleep(100);
    const tab = await resolveTab(tabId);
    // Firefox may show a blank page for a moment before an error page.
    if (isBlank(tab.url)) continue;
    if (!originOf(tab.url) || !(await mayDescribe(tab.url))) return null;
    let page;
    try {
      const code = '({ origin: location.origin, created: performance.timeOrigin })';
      [page] = await browser.tabs.executeScript(tabId, { code, runAt: 'document_start' });
    } catch {
      // One of Firefox's own pages: an error page, which keeps the address that
      // failed, or a viewer. The icon tells which, but arrives a little later.
      const icon = (await resolveTab(tabId)).favIconUrl;
      if (!icon) continue;
      const isError = icon.startsWith('chrome://global/skin/icons/') && !icon.endsWith('/pdf.svg');
      return isError ? 'Firefox could not load this address and is showing an error page.' : null;
    }
    if (page?.origin !== originOf(tab.url)) continue; // that blank page again
    // Downloads and empty responses leave the old page in place. A redirect
    // back to the same address looks alike, but makes a new document.
    if (!before || tab.url !== before || withoutHash(new URL(requested).href) === withoutHash(before)) return null;
    // Firefox rounds this time, by up to 17 ms when resisting fingerprinting.
    if (page.created < since - 50) return 'The tab stayed on the page it was on: the address started a download or returned nothing to show.';
    return null;
  }
  return null;
}

/**
 * Add "https://" to an address given without a scheme, or "http://" on this
 * computer, where development servers rarely have certificates.
 */
function withScheme(url) {
  url = url.trim();
  // "localhost:3000" looks like a scheme, but a port number follows the colon.
  if (/^[a-z][a-z0-9+.-]*:/i.test(url) && !/^[^/:?#]+:\d+([/?#]|$)/.test(url)) return url;
  const local = /^(localhost|[a-z0-9.-]+\.localhost|127\.\d+\.\d+\.\d+|\[::1\])([:/?#]|$)/i.test(url);
  return `${local ? 'http' : 'https'}://${url}`;
}

/**
 * Run an action in a page, then wait for any navigation it triggered and
 * report where that led.
 * @param {string} key  Name for the action's own result.
 */
async function actAndSettle(tab, key, op, args) {
  const opened = [];
  const onCreated = (t) => {
    if (t.openerTabId === tab.id) opened.push(t.id);
  };
  browser.tabs.onCreated.addListener(onCreated);
  let result;
  try {
    const { value, note } = await act(tab, op, args);
    result = note ? { note } : { [key]: value };
    await sleep(300);
  } finally {
    browser.tabs.onCreated.removeListener(onCreated);
  }

  const settled = async (id) => {
    const t = await browser.tabs.get(id).catch(() => null);
    if (t?.status !== 'loading') return t;
    await waitForLoad(id, { timeoutMs: 10_000, started: true });
    return browser.tabs.get(id).catch(() => null);
  };
  const [after, ...newTabs] = await Promise.all([tab.id, ...opened].map(settled));
  if (!after) result.tabClosed = true;
  else if (windowIsOn(after.windowId)) Object.assign(result, { navigated: after.url !== tab.url }, await titleAndUrl(after));
  else result.note = 'The action was done, but the user has since switched the bridge off in this window.';
  const stillOpen = newTabs.filter((t) => t && windowIsOn(t.windowId));
  if (stillOpen.length) result.openedTabs = await Promise.all(stillOpen.map(summariseTab));
  return result;
}

async function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

// CSS pixels per image pixel in each tab's latest screenshot, so click can
// turn a position in the image back into a position on the page.
const screenshotScale = new Map(); // tabId -> number
browser.tabs.onRemoved.addListener((tabId) => screenshotScale.delete(tabId));

/** Describe a tab after a load. `url` is the address asked for, if there was one. */
async function loadResult(tabId, { loaded, url, before = null, since }) {
  const problem = url && !isBlank(url) && loaded ? await loadProblem(tabId, url, before, since) : null;
  const tab = await resolveTab(tabId);
  return { ...(await summariseTab(tab)), loaded: loaded && !problem, ...(problem ? { note: problem } : {}) };
}

// --------------------------------------------------------------- commands

export const commands = {
  async list_tabs() {
    await ensureTabsAllowed();
    const all = await browser.tabs.query({});
    const tabs = all.filter((t) => windowIsOn(t.windowId));
    return {
      tabs: await Promise.all(tabs.map(summariseTab)),
      ...(tabs.length < all.length ? { note: 'The user has switched the bridge off in some windows, so their tabs are not listed.' } : {}),
    };
  },

  async new_tab({ url, windowId }) {
    // Chosen before any prompt, which would take the focus.
    windowId = await resolveWindow(windowId);
    assertWindowOn(windowId);
    if (!url || isBlank(url)) return summariseTab(await browser.tabs.create({ url: 'about:blank', active: true, windowId }));
    url = withScheme(url);
    await ensureAllowed(url, 'open a page');
    assertWindowOn(windowId);
    const since = Date.now();
    const { id } = await browser.tabs.create({ url, active: true, windowId });
    const loaded = await waitForLoad(id, { started: true });
    return loadResult(id, { loaded, url, since });
  },

  async select_tab({ tabId }) {
    await ensureTabsAllowed();
    const tab = await resolveTab(tabId);
    await browser.tabs.update(tab.id, { active: true });
    await browser.windows.update(tab.windowId, { focused: true });
    return summariseTab(await browser.tabs.get(tab.id));
  },

  async close_tab({ tabId }) {
    await ensureTabsAllowed();
    const tab = await resolveTab(tabId);
    await browser.tabs.remove(tab.id);
    return { closed: tab.id };
  },

  async navigate({ url, tabId }) {
    const tab = await resolveTab(tabId);
    // Start waiting only once permission is settled, so time spent on the
    // prompt doesn't count against the page load.
    if (url === 'back' || url === 'forward' || url === 'reload') {
      if (!isBlank(tab.url)) await allowedTab(tab.id, url === 'reload' ? 'reload a page' : 'move through the history of a tab');
      if (url === 'reload') {
        const loaded = waitForLoad(tab.id);
        await browser.tabs.reload(tab.id);
        return loadResult(tab.id, { loaded: await loaded });
      }
      let started = false;
      const onUpdated = () => (started = true);
      browser.tabs.onUpdated.addListener(onUpdated, { tabId: tab.id, properties: ['status', 'url'] });
      try {
        const loaded = waitForLoad(tab.id, { startMs: HISTORY_START_MS });
        await (url === 'back' ? browser.tabs.goBack(tab.id) : browser.tabs.goForward(tab.id));
        const finished = await loaded;
        // Firefox doesn't say when there's nowhere to go; nothing happens.
        if (!started) throw new CommandError(`Can't go ${url}: there is no page to go to in this tab's history.`, 'NO_HISTORY');
        return await loadResult(tab.id, { loaded: finished });
      } finally {
        browser.tabs.onUpdated.removeListener(onUpdated);
      }
    }
    if (!isBlank(url)) url = withScheme(url);
    await ensureAllowed(url, 'open a page');
    const before = (await resolveTab(tab.id)).url;
    const since = Date.now();
    const loaded = waitForLoad(tab.id);
    await browser.tabs.update(tab.id, { url });
    return loadResult(tab.id, { loaded: await loaded, url, before, since });
  },

  async screenshot({ tabId }) {
    const tab = await allowedTab(tabId, 'take a screenshot');
    if (!tab.active) {
      await browser.tabs.update(tab.id, { active: true });
      await sleep(150); // let it paint
    }
    // Ask the page for its viewport so the image can be scaled to CSS
    // pixels. Very wide windows are scaled further; click undoes that.
    let info = null;
    try {
      info = await runAgent(tab, 'pageInfo');
    } catch (err) {
      if (['SITE_CHANGED', 'CANCELLED', 'WINDOW_OFF'].includes(err.code)) throw err;
      /* some pages can't be scripted; send the raw capture */
    }
    const { windowId } = await resolveTab(tab.id);
    assertSession(tab.session);
    const raw = await browser.tabs.captureVisibleTab(windowId, { format: 'png' });
    // The capture is of whatever is showing, so check that's still this tab and site.
    const now = await resolveTab(tab.id);
    if (now.windowId !== windowId || !now.active || originOf(now.url) !== originOf(tab.url)) throw siteChanged();
    const bitmap = await createImageBitmap(await (await fetch(raw)).blob());
    let width = info?.viewportWidth || bitmap.width;
    let height = info?.viewportHeight || bitmap.height;
    if (width > MAX_SCREENSHOT_WIDTH) {
      height = Math.round((height * MAX_SCREENSHOT_WIDTH) / width);
      width = MAX_SCREENSHOT_WIDTH;
    }
    screenshotScale.set(tab.id, info ? info.viewportWidth / width : 1);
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
    const tab = await allowedTab(tabId, 'read a page');
    return { text: await runAgent(tab, 'readPage', args) };
  },

  async click({ tabId, ref, x, y }) {
    if (!ref && (x == null || y == null)) throw new CommandError('Give either ref or both x and y.', 'BAD_ARGS');
    const tab = await allowedTab(tabId, 'click on a page');
    if (!ref) {
      const scale = screenshotScale.get(tab.id) ?? 1;
      x *= scale;
      y *= scale;
    }
    return actAndSettle(tab, 'clicked', 'click', { ref, x, y });
  },

  async type({ tabId, ...args }) {
    const tab = await allowedTab(tabId, 'type on a page');
    if (args.submit) return actAndSettle(tab, 'typed', 'type', args);
    const { value, note } = await act(tab, 'type', args);
    return note ? { note } : { typed: value };
  },

  async select_option({ tabId, ...args }) {
    const tab = await allowedTab(tabId, 'choose options on a page');
    const { value, note } = await act(tab, 'selectOption', args);
    return note ? { note } : { selected: value };
  },

  async press_key({ tabId, key }) {
    const tab = await allowedTab(tabId, 'press keys on a page');
    return actAndSettle(tab, 'pressed', 'pressKey', { key });
  },

  async scroll({ tabId, ...args }) {
    const tab = await allowedTab(tabId, 'scroll a page');
    return await runAgent(tab, 'scroll', args);
  },

  async wait_for({ tabId, text, ms, timeoutMs = 10_000 }) {
    if (ms != null && !text) {
      await sleep(ms);
      return { waited: ms };
    }
    if (!text) throw new CommandError('Give text to wait for, or ms.', 'BAD_ARGS');
    let tab = await allowedTab(tabId, 'read a page');
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      try {
        if (await runAgent(tab, 'hasText', { text })) return { found: true, afterMs: Date.now() - start };
      } catch (err) {
        // The page may be mid-navigation, so keep polling. If it landed on
        // another site, that site needs permission too.
        if (err.code === 'CANCELLED') throw err;
        await resolveTab(tab.id); // stop if the tab was closed
        if (err.code === 'SITE_CHANGED') tab = await allowedTab(tab.id, 'read a page');
      }
      await sleep(250);
    }
    return { found: false, afterMs: Date.now() - start };
  },

  async console_logs({ tabId, level, clear }) {
    const tab = await allowedTab(tabId, 'read console messages');
    return await runAgent(tab, 'consoleLogs', { level, clear });
  },
};

export async function dispatch(method, params) {
  const handler = Object.hasOwn(commands, method) ? commands[method] : null;
  if (!handler) throw new CommandError(`Unknown command "${method}"`, 'UNKNOWN_COMMAND');
  return handler(params ?? {});
}

export { CommandError, PermissionError };
